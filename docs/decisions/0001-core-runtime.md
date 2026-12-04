# Core 구현과 배포 방향

관련 이슈: [#2](https://github.com/RefinedStone/akra-tunnel-core/issues/2), [#3](https://github.com/RefinedStone/akra-tunnel-core/issues/3)

## 이번 구현 기준

이슈 #2에 정해 둔 기본안 A를 기준으로 host와 독립적인 core를 분리합니다. 기존 Node ESM 구현을 재사용하고 공개 계약은 TypeScript 선언과 strict 소비자 타입 검사로 관리합니다. 현재 실행 파일은 `.mjs`, 공개 타입은 `.d.ts`·`.d.mts`입니다. TypeScript 소스로 전체 재작성했다고 표현하지 않습니다.

Rust 세션 엔진이나 Rust MCP 서버는 기본안 A의 완료 조건에 포함되지 않습니다. 별도 결정에서 선택 B 또는 C를 채택하면 별도 전환 작업으로 진행합니다.

## 경계

- core는 Page/CDP port, 세션 상태·복구·전달 판단, host 임대 및 protocol 계약을 소유합니다.
- frontend는 Electron 보기·partition, 로그인 UI, 탐색 제한, 사용자 인계와 host 운영을 맡습니다.
- core 실행 의존성에는 Electron, sharp, Playwright를 포함하지 않습니다. frontend 전용 기능은 frontend가 설치합니다.
- Node 22 이상에서 소스 ESM을 직접 실행하므로 배포 시 별도 transpile이나 postinstall 빌드가 필요하지 않습니다.
- 공개 타입 컴파일과 JavaScript 구문·기능 시험을 `npm run verify`로 검증합니다.
- git 고정 commit SHA와 lockfile을 유지하고, tarball도 동일 소스에서 생성합니다.

## 배포 검증

`npm run verify:package`는 실제 tarball을 만든 뒤 새 임시 소비자 폴더에 production 의존성만 설치합니다. 설치한 모든 공개 export를 import하고, 타입이 제공되는 모든 export를 별도 소비자 TypeScript 프로그램에서 검사합니다. 원본 worktree의 의존성을 우연히 사용하는지, 패키지에 테스트·로그가 섞였는지, 금지한 브라우저·native 의존성이 설치되는지도 검사합니다.

기존 private 저장소의 git 이력은 가져오지 않습니다. 파일을 이동할 때 제3자 고지는 보존하고 실제 계정 자료·배포 기록을 포함하지 않습니다.
