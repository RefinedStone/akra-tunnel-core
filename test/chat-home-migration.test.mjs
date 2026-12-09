import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireHostLease, ChatSessionService, selectChatHome } from "../chat.mjs";

const jobs = "chat-jobs-v1";
const marker = "migration-v1.json";
const seal = ".akra-migration.json";
const digest = value => createHash("sha256").update(value).digest("hex");

async function renameFixture(from, to) {
  await assert.rejects(lstat(to), { code: "ENOENT" });
  await rename(from, to);
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "akra-chat-home-"));
  const leases = [];
  t.after(async () => {
    await Promise.all(leases.map(lease => lease.release()));
    await rm(root, { recursive: true, force: true });
  });
  const sourceHome = path.join(root, "launcher");
  const destinationHome = path.join(root, "desktop");
  await mkdir(path.join(sourceHome, jobs), { recursive: true });
  const select = async (renameNoReplace = renameFixture) => {
    const selection = await selectChatHome({ sourceHome, destinationHome, renameNoReplace });
    if (selection.lease) leases.push(selection.lease);
    return selection;
  };
  const writeRecord = async (requestId, fields) => {
    const name = digest(requestId) + ".json";
    await writeFile(path.join(sourceHome, jobs, name), JSON.stringify({ requestId, ...fields }));
    return name;
  };
  return { sourceHome, destinationHome, select, writeRecord, leases };
}

const complete = { delivery: "message_observed", phase: "complete", evidence: "dom", recovery: "none", resumes: 0, result: "saved" };
const reserved = { delivery: "not_sent", phase: "unknown", sendAttempts: 0 };

test("publish a durable transaction and keep a single writable home", async t => {
  const { sourceHome, destinationHome, select, writeRecord, leases } = await fixture(t);
  const instruction = "synthetic fixture";
  const fingerprint = digest(JSON.stringify(["new", null, instruction, 0]));
  const finished = await writeRecord("complete", { ...complete, fingerprint });
  const unsent = await writeRecord("pre-send-failure", { ...reserved, submissionFinished: true });
  const steps = [];
  const selected = await select(async (from, to) => {
    assert.equal(await acquireHostLease(sourceHome), null);
    assert.equal(await acquireHostLease(destinationHome), null);
    steps.push(path.basename(to));
    await renameFixture(from, to);
  });
  assert.equal(selected.state, "migrated");
  assert.deepEqual(steps, [seal, jobs, marker]);
  const journal = JSON.parse(await readFile(path.join(destinationHome, jobs, seal), "utf8"));
  assert.equal(journal.sourceHome, await realpath(sourceHome));
  assert.equal(JSON.parse(await readFile(path.join(destinationHome, marker), "utf8")).transactionId, journal.transactionId);
  assert.deepEqual(journal.files.map(file => file.name).sort(), [finished, unsent].sort());
  for (const file of journal.files) {
    const original = await readFile(path.join(sourceHome, jobs, file.name));
    assert.equal(digest(original), file.sha256);
    assert.deepEqual(await readFile(path.join(destinationHome, jobs, file.name)), original);
  }
  const launcher = await acquireHostLease(sourceHome);
  assert(launcher);
  leases.push(launcher);
  await selected.lease.release();
  await writeFile(path.join(destinationHome, jobs, finished), JSON.stringify({ requestId: "complete", ...complete, fingerprint, result: "newer" }));
  const restarted = await select(() => assert.fail("already committed"));
  await restarted.lease.release();
  await unlink(path.join(destinationHome, marker));
  const recovered = await select();
  const chat = new ChatSessionService({ home: recovered.home, lease: recovered.lease, pageFor: () => assert.fail("completed record opened a page") });
  const repeated = await chat.submit({ requestId: "complete", session: { mode: "new" }, instruction, maxResumes: 0 });
  assert.equal(repeated.phase, "complete");
  assert.equal(await chat.readResult("complete"), "newer");
});

test("keep the shared lease while old work is unfinished or sending is uncertain", async t => {
  const { sourceHome, destinationHome, select, writeRecord } = await fixture(t);
  const launcher = await acquireHostLease(sourceHome);
  assert.deepEqual(await select(), { state: "busy", blockedBy: "source" });
  await launcher.release();
  for (const record of [
    reserved,
    { delivery: "sending", phase: "unknown" },
    { delivery: "send_uncertain", phase: "stopped" },
    { delivery: "message_observed", phase: "running" },
    { delivery: "message_observed", phase: "failed" },
  ]) {
    await writeRecord("unfinished", record);
    const selected = await select(() => assert.fail("active work was published"));
    assert.equal(selected.state, "shared");
    assert.equal(selected.reason, "unfinished_work");
    assert.equal(await acquireHostLease(sourceHome), null);
    await assert.rejects(lstat(path.join(destinationHome, jobs)), { code: "ENOENT" });
    await selected.lease.release();
  }
  await writeRecord("unfinished", { ...reserved, phase: "stopped" });
  assert.equal((await select()).state, "migrated");
});

test("retry a partial copy without removing it and recover each published step", async t => {
  for (const crashBefore of [seal, jobs, marker]) {
    await t.test(crashBefore, async t => {
      const { sourceHome, destinationHome, select, writeRecord } = await fixture(t);
      const name = await writeRecord("complete", complete);
      await assert.rejects(select(async (from, to) => {
        if (path.basename(to) === crashBefore) throw new Error("simulated interruption");
        await renameFixture(from, to);
      }), /simulated interruption/);
      const oldStages = (await readdir(destinationHome)).filter(entry => entry.startsWith(jobs + ".staging-"));
      const launcher = crashBefore === seal ? null : await acquireHostLease(sourceHome);
      try {
        if (crashBefore !== seal) assert(launcher);
        const recovered = await select();
        assert.equal(recovered.state, "migrated");
        assert.equal(await readFile(path.join(recovered.home, jobs, name), "utf8"), await readFile(path.join(sourceHome, jobs, name), "utf8"));
        if (crashBefore === seal) {
          assert.deepEqual(recovered.incompleteStages, oldStages);
          assert((await lstat(path.join(destinationHome, oldStages[0]))).isDirectory());
        }
      } finally { await launcher?.release(); }
    });
  }
});

test("restore a published marker's renamed directory and reject missing sealed records", async t => {
  const { destinationHome, select, writeRecord } = await fixture(t);
  const name = await writeRecord("complete", complete);
  const selected = await select();
  await selected.lease.release();
  const { transactionId } = JSON.parse(await readFile(path.join(destinationHome, marker), "utf8"));
  const target = path.join(destinationHome, jobs);
  const stage = target + ".staging-" + transactionId;
  await rename(target, stage);
  const restored = await select();
  assert.equal(restored.state, "migrated");
  await restored.lease.release();
  await rename(path.join(target, name), path.join(target, "retained"));
  await assert.rejects(select(), /CHAT_HOME_MIGRATION_BROKEN/);
  assert((await lstat(path.join(target, "retained"))).isFile());
});

test("fail closed on an unsealed final directory", async t => {
  const { destinationHome, select } = await fixture(t);
  await mkdir(path.join(destinationHome, jobs), { recursive: true });
  await assert.rejects(select(() => assert.fail("unknown destination was modified")), /CHAT_HOME_MIGRATION_BROKEN/);
  assert((await lstat(path.join(destinationHome, jobs))).isDirectory());
});

test("two simultaneous starts elect one desktop host", async t => {
  const { select } = await fixture(t);
  const results = await Promise.all([select(), select()]);
  assert.equal(results.filter(result => result.state === "migrated").length, 1);
  assert.equal(results.filter(result => result.state === "busy").length, 1);
});

const crashWorker = `
import { rename } from "node:fs/promises";
import path from "node:path";
const [entry, sourceHome, destinationHome, crashAt] = process.argv.slice(1);
const { selectChatHome } = await import(entry);
await selectChatHome({
  sourceHome, destinationHome,
  async renameNoReplace(from, to) {
    const step = path.basename(to);
    if (crashAt !== "records" || step !== ".akra-migration.json") await rename(from, to);
    if (crashAt === step || crashAt === "records") {
      process.send("checkpoint");
      await new Promise(resolve => process.once("message", resolve));
    }
  }
});
throw new Error("missed checkpoint");
`;

test("a killed host restarts from each on-disk checkpoint", { timeout: 10000 }, async t => {
  for (const crashAt of ["records", seal, jobs, marker]) {
    await t.test(crashAt, async t => {
      const { sourceHome, destinationHome, select, writeRecord } = await fixture(t);
      const name = await writeRecord("complete", complete);
      const homeModule = new URL("../chat.mjs", import.meta.url).href;
      const child = spawn(process.execPath, ["--input-type=module", "-e", crashWorker, homeModule, sourceHome, destinationHome, crashAt], {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      const exited = once(child, "exit");
      try {
        const checkpoint = once(child, "message").then(([value]) => value);
        assert.equal(await Promise.race([checkpoint, exited]), "checkpoint");
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      }
      const recovered = await select();
      assert.equal(recovered.state, "migrated");
      assert.deepEqual(await readFile(path.join(destinationHome, jobs, name)), await readFile(path.join(sourceHome, jobs, name)));
    });
  }
});

test("reject a changed record in sealed staging before the commit point", async t => {
  const { destinationHome, select, writeRecord } = await fixture(t);
  const name = await writeRecord("complete", complete);
  await assert.rejects(select(async (from, to) => {
    if (path.basename(to) === jobs) throw new Error("simulated interruption");
    await renameFixture(from, to);
  }), /simulated interruption/);
  const staging = (await readdir(destinationHome)).find(name => name.startsWith(jobs + ".staging-"));
  const record = path.join(destinationHome, staging, name);
  await writeFile(record, "changed");
  await assert.rejects(select(), /CHAT_HOME_MIGRATION_BROKEN/);
  await assert.rejects(lstat(path.join(destinationHome, jobs)), { code: "ENOENT" });
  assert.equal(await readFile(record, "utf8"), "changed");
});
