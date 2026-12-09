import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { acquireHostLease, leaseState, syncDirectory, writeSynced } from "./host-lease.mjs";

const jobs = "chat-jobs-v1";
const marker = "migration-v1.json";
const seal = ".akra-migration.json";
const stagingPrefix = jobs + ".staging-";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const sha256 = /^[\da-f]{64}$/;
const recordName = /^[\da-f]{64}\.json$/;
const digest = value => createHash("sha256").update(value).digest("hex");
const broken = () => new Error("CHAT_HOME_MIGRATION_BROKEN");

async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function json(file) {
  const entry = await info(file);
  if (!entry) return null;
  if (!entry.isFile()) throw broken();
  let value;
  try { value = JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error instanceof SyntaxError) throw broken(); throw error; }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw broken();
  return value;
}

async function stagingDirectories(home) {
  return (await readdir(home))
    .filter(name => name.startsWith(stagingPrefix) && uuid.test(name.slice(stagingPrefix.length)))
    .sort();
}

// Inspect enough of the destination to avoid taking a launcher lease after
// the transaction has reached its seal. Validate all evidence under lease.
async function hasRecoveryEvidence(home) {
  for (const name of await stagingDirectories(home)) {
    if (await info(path.join(home, name, seal))) return true;
  }
  return !!(await info(path.join(home, jobs)) || await info(path.join(home, marker)));
}

async function readSeal(directory, transactionId, verifyContents = false) {
  if (!(await info(directory))?.isDirectory()) throw broken();
  const manifest = await json(path.join(directory, seal));
  if (manifest === null) return null;
  const names = new Set();
  if (typeof manifest.transactionId !== "string" || !uuid.test(manifest.transactionId) ||
      (transactionId && transactionId !== manifest.transactionId) ||
      typeof manifest.sourceHome !== "string" || !path.isAbsolute(manifest.sourceHome) ||
      !Array.isArray(manifest.files)) throw broken();
  for (const file of manifest.files) {
    if (typeof file?.name !== "string" || !recordName.test(file.name) || names.has(file.name) ||
        typeof file.sha256 !== "string" || !sha256.test(file.sha256) ||
        !(await info(path.join(directory, file.name)))?.isFile()) throw broken();
    if (verifyContents && digest(await readFile(path.join(directory, file.name))) !== file.sha256) throw broken();
    names.add(file.name);
  }
  return manifest;
}

async function publishMarker(home, transactionId, publish) {
  const pending = path.join(home, "." + marker + "-" + randomUUID());
  await writeSynced(pending, JSON.stringify({ transactionId }));
  await publish(pending, path.join(home, marker));
}

async function recover(home, publish) {
  const target = path.join(home, jobs);
  const committed = await json(path.join(home, marker));
  if (committed !== null && (typeof committed.transactionId !== "string" || !uuid.test(committed.transactionId))) throw broken();
  if (await info(target)) {
    const manifest = await readSeal(target, committed?.transactionId);
    if (!manifest) throw broken();
    if (!committed) await publishMarker(home, manifest.transactionId, publish);
    return { migrated: true, incompleteStages: [] };
  }

  const incompleteStages = [];
  let candidate;
  for (const name of await stagingDirectories(home)) {
    const id = name.slice(stagingPrefix.length);
    if (committed && committed.transactionId !== id) continue;
    const directory = path.join(home, name);
    const manifest = await readSeal(directory, id, !committed);
    if (!manifest) {
      incompleteStages.push(name);
      continue;
    }
    if (candidate) throw broken();
    candidate = { directory, id };
  }
  if (!candidate) {
    if (committed) throw broken();
    return { migrated: false, incompleteStages };
  }
  await publish(candidate.directory, target);
  if (!committed) await publishMarker(home, candidate.id, publish);
  return { migrated: true, incompleteStages };
}

function canMove(record) {
  switch (record.delivery) {
    case "not_sent":
      // Older final writes may lack submissionFinished. A reservation has
      // phase unknown, no reason and zero dispatch attempts.
      return record.submissionFinished === true || record.phase !== "unknown" ||
        typeof record.reason === "string" || record.sendAttempts === 1;
    case "host_acknowledged":
    case "message_observed":
    case "progress_observed":
      return record.phase === "complete" || record.phase === "stopped" || record.markerCount > 1;
    default:
      return false;
  }
}

async function sourceRecords(directory) {
  const entry = await info(directory);
  if (!entry) return [];
  if (!entry.isDirectory()) throw broken();
  const records = [];
  for (const name of (await readdir(directory)).sort()) {
    // An interrupted atomic record write can leave an unpublished temp file.
    if (name.startsWith(".") && uuid.test(name.slice(1))) continue;
    const file = path.join(directory, name);
    if (!recordName.test(name) || !(await info(file))?.isFile()) throw broken();
    const bytes = await readFile(file);
    let record;
    try { record = JSON.parse(bytes.toString("utf8")); }
    catch { throw broken(); }
    if (typeof record?.requestId !== "string" || digest(record.requestId) + ".json" !== name ||
        typeof record.phase !== "string") throw broken();
    if (!canMove(record)) return null;
    records.push({ name, sha256: digest(bytes) });
  }
  return records;
}

async function migrate(source, destination, files, publish) {
  const transactionId = randomUUID();
  const stage = path.join(destination, stagingPrefix + transactionId);
  await mkdir(stage, { mode: 0o700 });
  for (const { name, sha256 } of files) {
    const bytes = await readFile(path.join(source, jobs, name));
    if (digest(bytes) !== sha256) throw broken();
    await writeSynced(path.join(stage, name), bytes);
  }
  const pendingSeal = path.join(stage, "." + transactionId);
  await writeSynced(pendingSeal, JSON.stringify({ transactionId, sourceHome: source, files }));
  await publish(pendingSeal, path.join(stage, seal));
  // Persist the staging directory entry before publishing it on POSIX.
  await syncDirectory(destination);
  await publish(stage, path.join(destination, jobs));
  await publishMarker(destination, transactionId, publish);
}

/**
 * Choose a chat home before constructing a service. The selected lease belongs
 * to the caller. Busy results carry no lease. The host supplies a same-volume,
 * no-replace rename and on Windows uses a native write-through move.
 */
export async function selectChatHome({ sourceHome, destinationHome, renameNoReplace }) {
  if (typeof renameNoReplace !== "function") throw new TypeError("CHAT_HOME_RENAME_REQUIRED");
  await mkdir(destinationHome, { recursive: true, mode: 0o700 });
  const destination = await realpath(destinationHome);
  const publish = async (from, to) => {
    await renameNoReplace(from, to);
    await syncDirectory(path.dirname(to));
  };
  let sourceLease;
  let destinationLease;
  let retained;
  try {
    if (!(await hasRecoveryEvidence(destination))) {
      sourceLease = await acquireHostLease(sourceHome);
      if (!sourceLease && !(await hasRecoveryEvidence(destination))) {
        return { state: "busy", blockedBy: "source" };
      }
    }
    const source = leaseState(sourceLease)?.home;
    if (source === destination) throw broken();

    destinationLease = await acquireHostLease(destination);
    if (!destinationLease) {
      if (!sourceLease || await hasRecoveryEvidence(destination)) return { state: "busy", blockedBy: "destination" };
      retained = sourceLease;
      return { state: "shared", home: source, lease: retained, reason: "destination_busy", incompleteStages: [] };
    }
    const { migrated, incompleteStages } = await recover(destination, publish);
    if (!migrated) {
      if (!sourceLease) throw broken();
      const files = await sourceRecords(path.join(source, jobs));
      if (!files) {
        await destinationLease.release();
        destinationLease = null;
        retained = sourceLease;
        return { state: "shared", home: source, lease: retained, reason: "unfinished_work", incompleteStages };
      }
      await migrate(source, destination, files, publish);
    }
    await sourceLease?.release();
    sourceLease = null;
    retained = destinationLease;
    return { state: "migrated", home: destination, lease: retained, incompleteStages };
  } finally {
    try { if (sourceLease !== retained) await sourceLease?.release(); }
    finally { if (destinationLease !== retained) await destinationLease?.release(); }
  }
}
