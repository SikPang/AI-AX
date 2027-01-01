# Codex 심층 검수 훅

Codex가 구현을 마치려는 시점에 **별도의 읽기 전용 Codex 리뷰**를 실행하고, 중요한 지적은 원래 구현 세션에 돌려보내 고치게 하는 자동화예요.

구현한 세션은 작업을 시작할 때 세운 가정을 이미 알고 있어요. 그래서 구현 세션의 대화 기록 없이, 원래 요청과 Git 변경분만 받은 리뷰어가 한 번 더 확인해요.

## 동작 방식

```text
[심층] 요청 → 작업 전 스냅샷 → 구현 → 제출본 고정 → 읽기 전용 리뷰
                                                        ├─ P0·P1     → 원래 세션에 수정 요청 → 재검수
                                                        ├─ P2·P3만   → 보고하고 종료
                                                        └─ 지적 없음 → 검수 완료 알림
```

| Hook 이벤트 | 하는 일 |
|---|---|
| `UserPromptSubmit` | `[심층]` 요청이면 작업 전 Git 스냅샷을 저장해요. |
| `Stop` | 제출본을 검수하고, 필요하면 같은 작업을 이어 가도록 요청해요. |
| `Interrupt` | 중단 상태를 기록하고, 뒤늦게 돌아온 검수 결과는 적용하지 않아요. |

- **검토 대상 고정** — 사용자의 스테이징을 건드리지 않고 작업 전후를 Git 트리로 기록해요. 회차마다 별도 리뷰 저장소를 만들어 두 트리의 차이를 보여 줘요.
- **역할 분리** — 리뷰어는 읽기 전용이고 Hook을 끈 채 실행돼요. 수정은 구현 세션이 해요.
- **지적은 검증 대상** — 구현 세션에는 지적을 직접 재현해 확인한 것만 원래 작업 범위 안에서 고치고, 관련 테스트를 실행하라고 요청해요.
- **전체 재검수** — 수정 후에도 작업 시작점부터의 전체 변경을 다시 검수해요.
- **반복 제한** — 수정 요청은 최대 세 번, 리뷰는 최대 네 번이에요.

## 구성

| 파일 | 역할 |
|---|---|
| [`deep_review_hook.py`](deep_review_hook.py) | Hook 이벤트 처리, 턴 상태 저장, 알림과 수정 요청 반환 |
| [`review_gate.py`](review_gate.py) | Git 스냅샷, 리뷰 실행, 결과 검증, CLI 실행 |
| [`review_usage.py`](review_usage.py) | 리뷰 세션 로그 찾기, 선택적인 사용량 집계 |
| [`install_mac.sh`](install_mac.sh) | macOS용 훅 설치 |
| [`install_wsl.sh`](install_wsl.sh) | Ubuntu에 훅을 설치하고 Windows Codex와 연결 |
| [`windows_bridge.py`](windows_bridge.py) | Windows 작업 폴더를 Ubuntu 경로로 변환하고 훅 실행 |
| [`test_review_process.py`](test_review_process.py) | 모의 Codex를 사용하는 자동화 테스트 |

## 설치

훅을 실행하는 환경에 Bash, Git 2.31 이상, Python 3.8 이상과 로그인된 최신 Codex CLI가 필요해요. 설치 시 다른 훅은 보존하고, 기존 `hooks.json`을 갱신할 때는 직전 파일을 `hooks.json.bak`에 저장해요. 훅 코드를 업데이트했다면 같은 설치 스크립트를 다시 실행해요.

### macOS

저장소 루트에서 실행해요.

```sh
bash review-process/install_mac.sh
```

`${CODEX_HOME:-$HOME/.codex}`에 훅 설정과 실행 파일을 설치해요. 새 훅은 macOS Codex CLI의 `/hooks`에서 `UserPromptSubmit`, `Stop`, `Interrupt`를 확인하고 승인해요. [Codex 훅 문서](https://learn.chatgpt.com/docs/hooks)

### Windows Codex + Ubuntu WSL 2

Windows에 있는 Git 프로젝트에서 Windows Codex로 메인 작업을 진행하고, `[심층]` 훅과 독립 리뷰는 Ubuntu WSL에서 실행해요. Ubuntu의 기본 사용자로 WSL 터미널을 열고, Codex 로그인 상태를 확인한 뒤 저장소 루트에서 실행해요.

```sh
codex login status
bash review-process/install_wsl.sh
```

설치 스크립트는 Windows의 `CODEX_HOME`이나 `%USERPROFILE%\.codex`에서 `hooks.json`을 찾아 세 이벤트에 `wsl.exe --distribution <배포판> --exec` 호출을 등록해요. Windows Codex가 다른 설정 폴더를 사용한다면 경로를 직접 지정할 수 있어요.

```sh
bash review-process/install_wsl.sh --windows-codex-home 'C:\Users\이름\Codex Home'
```

새 훅은 **Windows Codex CLI**의 `/hooks`에서 `UserPromptSubmit`, `Stop`, `Interrupt`를 확인하고 승인해요. 이후 PowerShell에서 Windows 로컬 프로젝트를 열고 Windows Codex에 `[심층]`으로 시작하는 작업을 요청해요. Windows가 보낸 `cwd`(예를 들어 `C:\Users\이름\project`)를 브리지가 `wslpath`로 Ubuntu 경로로 바꾸며, 작업 전 스냅샷과 독립 리뷰는 Ubuntu에서 실행돼요. [Codex 훅 승인 안내](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks)

리뷰는 Ubuntu의 Codex 구독 로그인과 모델 설정을 사용해요. 실행 기록은 Ubuntu의 `${CODEX_HOME:-$HOME/.codex}/deep-review-runs/`에서 확인할 수 있어요.

## 사용

Git 프로젝트에서 프롬프트를 `[심층]`으로 시작해요.

```text
[심층] 장바구니의 합계 계산을 수정하고 테스트를 실행해줘.
```

- 프롬프트를 제출할 때 작업 트리를 기록해요. Codex가 응답을 마칠 때 읽기 전용 리뷰가 작업 전후의 Git 파일 변경분을 검수해요.
- **P0·P1**이 나오면 같은 작업을 이어서 해당 지적의 재현과 수정을 요청해요. 수정 후 자동으로 다시 검수해요. 최대 세 번 수정하며, 수정 뒤 변경분이 그대로면 남은 지적을 보고해요.
- **P2·P3**는 Codex 화면 메시지와 전체 검수 결과 파일에서 확인할 수 있어요.
- 변경이 없는 작업은 검수를 건너뛰어요. 검수 실패나 중단은 별도로 표시해요.
- 하위 에이전트의 요청, 계획 모드, Git 작업 트리 밖의 요청은 검수하지 않아요.
- 리뷰는 Codex의 모델 설정을 사용해요. 리뷰 모델을 따로 지정하려면 Codex를 실행할 환경에 `CODEX_DEEP_REVIEW_MODEL`을 설정해요.
- 리뷰 한 회차의 제한 시간은 540초예요.
- 실행 기록은 `$CODEX_HOME/deep-review-runs/` 아래에 남아요. 각 검수 회차의 `findings.json`에 전체 지적과 파일 위치가 있어요.

## Hook 없이 CLI로 실행

작업 요청을 파일에 담아 실행하면, 구현부터 검수와 수정까지 이어서 진행해요. 저장소 루트에서 실행하는 예시예요.

```sh
python3 -B review-process/review_gate.py \
  --task-file task.txt \
  --acceptance-file acceptance.txt \
  --check python3 -B -m unittest discover -s review-process
```

| 옵션 | 설명 |
|---|---|
| `--task-file` | 작업 요청 파일 (필수) |
| `--cwd` | 작업할 저장소 (기본값은 현재 디렉터리) |
| `--acceptance-file` | 리뷰와 수정에 함께 전달할 수용 조건 |
| `--session`, `--base` | 기존 CLI 세션의 변경분부터 검수해요. 세션 ID와 작업 전 리비전을 함께 지정해요. |
| `--max-repairs` | 최대 수정 횟수 (기본값 3) |
| `--artifacts` | 기록을 남길 빈 디렉터리. 저장소 밖이어야 하며, 생략하면 임시 디렉터리를 만들어요. |
| `--check` | P0·P1이 남지 않았을 때 실행할 검증 명령. 맨 마지막에 지정해요. |

- 구현과 수정 세션의 권한은 Codex 설정을 따르므로, 파일을 고칠 수 있는 설정이 필요해요.
- 종료 코드는 `review-clear`, `report-only`, `no-changes`일 때 0이고 나머지는 1이에요.
- 실행 상태는 기록 디렉터리의 `status.json`에 남아요.

## 테스트

```sh
python3 -B -m unittest discover -s review-process -v
```

저장소 루트에서 실행하면 임시 Codex 설정과 모의 리뷰 결과로 설치, 재설치, 등급별 분기와 재검수를 검증해요. 실패, 중단, 수정 한도, Git 스냅샷도 확인해요. 실제 모델의 지적 발견율을 검증하는 테스트는 아니에요.

## 알아 둘 점

- Hook 방식은 검증 명령을 직접 실행하지 않아요. 구현 세션에 테스트를 요청할 뿐이에요.
- 추적되지 않는 Git 무시 파일은 검수에서 빠져요.
- 같은 작업 트리에서 다른 작업이 동시에 바꾼 파일은 검수 범위에 섞일 수 있어요.
- 리뷰 세션과 체크아웃은 분리하지만 Codex 설정 디렉터리는 공유해요.
- 리뷰 결과를 Codex 내부 세션 로그에서 읽기 때문에, CLI를 업데이트하면 호환성을 확인해야 해요.
- 파일 내용이 원본 저장소의 Git 객체에 기록될 수 있어요. 리뷰 체크아웃과 로그는 자동으로 지워지지 않아요.
