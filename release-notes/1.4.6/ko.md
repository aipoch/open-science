## ✨ 하이라이트

- **메시지 센터에서 팀 소식을 확인하세요.** 팀에 로그인하면 메시지 벨에 **Team** 탭이 생겨 조직 공지, 새로 업로드된 팀 스킬과 공유된 팀 케이스, 그리고 설치한 팀 스킬의 업데이트 또는 제거 소식을 확인할 수 있습니다. 새 소식이 도착하면 실시간 토스트로 알려 주며, 실시간 스트리밍으로 가볍게 동기화됩니다. (#5134)
- **오프라인에서 열리는 편집 가능한 3D 장면.** 내장 3D Assets 스킬이 이제 JavaScript 도구를 사용해 세션의 정확한 아티팩트 버전, 첨부 파일, Notebook 결과를 바탕으로 독립형 대화형 장면을 만듭니다. 검토한 그림, 표, 3D 모델을 논문 섹션이나 영상 큐에 연결해 게시하고, 오프라인에서 실행되는 단일 HTML 리더로 공유할 수 있습니다. (#5152)
- **연구 영상 내레이션을 위한 MiniMax 음성.** **설정 → 모델 → 시나리오 모델 → 음성 합성 → 음성 서비스**에서 **MiniMax**를 선택하면 API 엔드포인트를 직접 입력하지 않고도 중국 또는 글로벌 지역용 Speech 2.8 HD 또는 Turbo 음성을 구성할 수 있습니다. 선별된 프리셋에서 고르거나 사용자 지정 음성 ID를 입력할 수 있고, 저장하기 전에 샘플을 미리 들어 볼 수 있으며, 기본값은 로컬 영어 내레이션으로 유지됩니다. (#5140)
- **문헌 목록에서 참고문헌 첨부 파일을 바로 미리 보세요.** 이제 **문헌**의 각 행에는 **PDF** 버튼과 클립 버튼이 있어, PDF가 아닌 파일을 **표**, **이미지**, **기타 파일**로 그룹화해 보여 줍니다. 참고문헌에 파일이 여러 개면 파일 개수와 함께 선택 메뉴를 제공합니다. (#5127)
- **더 매끄러운 `.science` 패키지 작성과 가져오기.** `introduction.md` 또는 `introduction.html`이 들어 있는 폴더를 패키지 내보내기 편집기에 놓아 소개를 설정하고, 작업 공간 아무 곳에나 `.science` 파일을 끌어다 놓아 가져올 수 있습니다. 첨부 파일 색인이 없는 패키지도 작성기에서 바로 **논의**, 리플레이, 연구 영상 또는 **복제하여 계속**을 사용할 수 있습니다. (#5120, #5121, #5128)
- **더 다양한 모델과 이미지 선택지.** **GPT-6.3 Astra**가 이제 Vectrust, OpenCode Zen, OpenRouter, Requesty 게이트웨이 프리셋에 추가되었으며, **Hy-Image-3.5**를 Tencent TokenHub를 통해 중국 및 국제 지역에서 이미지 생성과 편집에 사용할 수 있습니다. (#5136, #5135)

## ⚠️ 범위 및 안전

- **팀 공지와 리소스 알림은 팀 서버에서 제공됩니다.** **Team** 탭은 팀 관리자가 게시한 공지를 정제된 Markdown으로 표시합니다 — 원시 HTML은 렌더링되지 않고, 외부 이미지는 리퍼러 없이 HTTPS로만 불러오며, 링크는 `noopener noreferrer`로 열립니다. 알림 상태는 활성 팀 세션 동안 메모리에 유지되며, 이전 버전의 팀 서버에 연결된 클라이언트는 이전 방식으로 자연스럽게 전환됩니다. [알려진 제한 사항](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#team-announcements-and-resource-notices-come-from-your-team-server) 및 [데이터 수신자](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#data-recipients)를 참조하세요. (#5134)
- **외부 음성 및 이미지 서비스가 처리할 콘텐츠를 받습니다.** MiniMax 음성을 선택하면 내레이션 텍스트(또는 짧은 미리보기 샘플)가 선택한 중국 또는 글로벌 엔드포인트로 전송되며, 모델 제공업체 요금이 부과될 수 있습니다. 지역을 변경할 때 다른 지역으로 자동으로 재시도하지 않습니다. **Hy-Image-3.5**는 생성 프롬프트와 원본 이미지를 Tencent TokenHub로 전송합니다. [알려진 제한 사항](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#local-first-storage-does-not-prevent-external-disclosure) 및 [데이터 수신자](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#data-recipients)를 참조하세요. (#5140, #5135)
- **폴더 권한을 해지하거나 축소하더라도 실행 중인 커널은 중지되지 않습니다.** 공유 폴더 접근을 제거하거나 읽기 전용으로 전환하면 새 작업에는 즉시 적용되지만, 실행 중인 Notebook은 종료될 때까지 기존 파일 접근 권한을 유지할 수 있습니다. 새 권한을 적용하려면 Notebook 도구 모음의 경고에서 사용 중이지 않은 영향받은 Notebook을 각각 다시 시작하세요. 다시 시작하면 저장된 파일과 결과는 유지되고 현재 메모리의 변수는 지워집니다. [알려진 제한 사항](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#revoking-a-folder-grant-does-not-stop-running-kernels) 및 [코드 및 Notebook 실행](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#code-and-notebook-execution)를 참조하세요. (#5086)
- **생성된 3D 장면은 오프라인에서 스크립트를 실행합니다.** 독립형 3D 장면은 인라인 JavaScript를 실행하고 장면에 포함된 근거 자료만 읽는 HTML 문서입니다. 스프레드시트와 CSV 입력은 8 MiB(XLSX는 압축 해제 시 32 MiB)로 제한되며, 미리보기와 전달된 장면 모두 오프라인 정책을 적용합니다. [알려진 제한 사항](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#extensions-and-remote-work-retain-their-granted-authority) 및 [에이전트 동작과 권한](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#agent-actions-and-permissions)를 참조하세요. (#5152)
- **런타임 기능 점검은 로컬 합성 턴을 실행합니다.** Open-Science는 OpenCode 워커를 공유하거나 외부 CodeBuddy CLI를 시작하거나 Codex에 위임하기 전에, 실제 실행 파일을 로컬 루프백 모델로 점검해 도구 및 권한 동작을 검증하며, 알 수 없는 도구 형식은 안전하게 거부합니다. OS 경로 검사는 실행 파일 시작을 원자적으로 만들지는 않지만 교체 경쟁 조건을 줄여 줍니다. [알려진 제한 사항](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#a-shared-agent-process-serves-one-project) 및 [에이전트 동작과 권한](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#agent-actions-and-permissions)를 참조하세요. (#5131, #5145, #5148)

## 🚀 새로운 기능

- 메시지 벨에 **Team** 탭이 추가되어 **공지**와 **설치된 스킬**의 읽지 않은 항목 배지를 보여 주고, 리소스 센터의 새 팀 스킬 및 공유된 팀 케이스로 바로 이동하는 링크를 제공하며, 로컬 파일을 그대로 유지하면서 설치된 팀 스킬의 업데이트 또는 **팀에서 제거됨** 상태를 표시합니다. (#5134)
- 팀 연결은 일시적인 네트워크, 시간 초과, 요청 제한 또는 5xx 새로 고침 오류로 로그아웃되지 않고 서버가 일시적으로 중단된 동안에도 세션을 유지하며, 연결이 복구되면 자동으로 다시 동기화합니다. (#5134)
- 3D Assets 스킬은 3D보내기, 되돌릴 수 있는 포즈, 공간 도구, CC0/MIT 머티리얼 프리셋을 갖춘 버전이 고정된 JavaScript 작업 공간을 준비하고, 전시물을 논문 섹션, 영상 큐, 그림, 저장된 Notebook 출력에 연결하며, 독립형 오프라인 HTML 장면으로보냅니다. (#5152)
- **설정 → 모델 → 시나리오 모델 → 음성 합성 → 음성 서비스**에 **중국** 및 **글로벌** 지역용 **MiniMax** 프리셋(`speech-2.8-hd` 및 `speech-2.8-turbo`)이 추가되었으며, 여덟 가지 언어에서 선별된 음성과 **사용자 지정 음성 ID** 옵션을 제공합니다. 지역을 전환하면 호환되는 음성은 유지되고 지역별 자격 증명과 비공개 음성 ID는 지워집니다. (#5140)
- **문헌** 참고문헌 목록의 첨부 파일 열에서 PDF가 하나면 바로 열고, PDF가 여러 개면 **PDF (n)** 선택 메뉴를 보여 주며, 클립 버튼에서는 PDF가 아닌 파일을 **표**, **이미지**, **기타 파일**로 그룹화해 보충 자료 표시도 그대로 유지합니다. (#5127)
- 패키지 소개 편집기는 끌어다 놓거나 선택한 폴더의 최상위에서 `introduction.md`와 `introduction.html`을 인식해 해당 형식으로 전환하고, 둘 다 있으면 현재 초안 형식을 사용하며, 하위 폴더의 소개는 알림과 함께 걸러뜁니다. (#5120)
- **GPT-6.3 Astra**가 Vectrust(Chat Completions 및 Responses), OpenCode Zen(Responses), OpenRouter, Requesty 게이트웨이 프리셋에 추가되어 이미지 입력과 추론 수준 설정을 지원합니다. (#5136)
- 이미지 서비스에서 Tencent TokenHub(**중국** 또는 **국제**)를 통해 **Hy-Image-3.5**를 연결해 단일 이미지 생성 및 편집을 사용할 수 있으며, 서명된 HTTP 이미지 링크는 다운로드 전에 HTTPS로 업그레이드됩니다. (#5135)
- 메모리 부족 토스트에서 이제 **컴퓨팅 열기**와 함께 간결한 CPU·메모리 샘플을 제공하며, 작업 공간에서는 컴퓨팅 미리보기를, 홈에서는 사이드 패널 프로세스 모니터를 엽니다. (#5129)

## 🔧 개선

- 공유 폴더 권한을 해지하거나 **읽기 전용**으로 전환하면 실행 중인 Notebook 프로세스를 기다리지 않고 즉시 저장되며, Notebook 도구 모음에 영향받은 세션이 표시되고 사용 중이지 않을 때 **이 Notebook 다시 시작**을 할 수 있습니다. (#5086)
- **지금 보내기**는 대기열 행을 간결하게 유지하고, 현재 실행이 먼저 끝나야 할 때 **이번 실행이 끝나면 전송**을 잠시 표시합니다. 전송이 확인되지 않은 메시지는 사용할 수 없는 전송 및 편집 컨트롤을 숨기면서 **메시지 복사**와 **제거** 동작은 유지합니다. (#5163)
- 첨부 파일 색인이 없는 가져온 패키지는 빈 안내 패널을 여는 대신 읽기 전용 작성기에 **논의**, **리플레이 보기**, 연구 영상 및 **복제하여 계속**을 표시합니다. (#5128)
- `.science` 패키지 미리보기에서 리소스를 가져올 때 펼칠 수 있는 경고 배너를 사용해 새로 고침, 신뢰, 충돌, 다시 시도 피드백을 한곳에 모아 보여 줍니다. (#5106)
- 스트리밍 대화와 툴팁의 메인 스레드 DOM 검사를 줄였습니다. 문서 전체를 감시하던 상주 변경 관찰자를 오버레이, 코드 블록, 다이어그램에 대한 얕은 범위의 관찰자로 교체했습니다. (#5061)
- 설정과 모바일 연결 패널이 하나의 확인된 원격 접근 상태를 공유하고, 화살표 키로 공유 모드를 활성화하지 않고 이동할 수 있으며, 클립보드 복사에 실패하면 선택 가능한 링크를 보여 줍니다. (#5142)
- 연구 영상 작성 시 구성된 공식 제공업체가 사고 과정 비활성화를 명시적으로 지원하는 경우에만 빈 Claude Messages 응답을 다시 시도하므로, 요청을 변경할 수 없는 게이트웨이에서 두 번째 유료 요청이 발생하지 않습니다. (#5147)

## 🐛 버그 수정

- MCP HTTP를 통한 Codex app-server 연결이 세션 ID당 하나의 세션 전송을 유지하므로, 초기화 후 핸드셰이크와 후속 도구 호출이 닫힌 전송에서 더 이상 실패하지 않습니다. (#5168)
- 실시간 질문 요청이 사라졌지만 저장된 질문이 여전히 대기 중이면, 대화가 "답변 대기 중" 상태로 멈추지 않도록 활성 실행의 질문 패널을 작성기에 다시 표시합니다. (#5169)
- 첫 메시지를 보내는 동안 카탈로그가 새로 고쳐지거나 읽기가 지연되어도 표시된 답변이 사라지지 않으며, 중지하거나 다시 시도할 때 빈 중복 항목이 남거나 세션 간에 초안과 업로드가 섞이지 않습니다. (#5151)
- **지금 보내기**로 보낸 대기 중 후속 메시지가 다음 메시지를 받기 전에 대화 분기에 반영되므로, 실행 중인 작업을 중지한 뒤 분기가 변경되었다는 오류가 발생하지 않습니다. (#5119)
- Windows에서 정리 과정 중 시간 초과, 종료 또는 중지된 Notebook 셸 명령이 기록과 에이전트 전달 전반에서 실행 상태, 종료 코드, 캡처된 출력 및 파일 근거를 유지합니다. (#5156)
- PDF에서 링크를 따라갔다가 돌아올 때 이전 스크롤 위치가 복원되지 않으며, 승인된 OpenCode 인계가 취소된 전송 시도를 이어받지 않고, 패키지된 Mac 앱의 시작 점검이 폴더 권한 추적 준비 후에 실행됩니다. (#5144)
- 중국어 CSV 또는 `.science` 파일명처럼 ASCII가 아닌 파일 이름이 업로드, 미리보기 및 패키지 전송 전반에서 밑줄로 바뀌지 않고 유지되며, 영향받은 이전 업로드도 안전하게 복구할 수 있습니다. (#5126)
- 문헌에서 모두 일치하는 항목을 선택한 상태에서 혼합 상태의 머리글 확인란을 해제하면 보이는 행만 선택 해제되며, 다른 페이지의 선택 항목과 제외 항목은 그대로 유지됩니다. (#5143)
- PDF 리더의 현재 페이지 표시기가 빠르게 스크롤하거나 페이지의 불러온 높이 변화로 뷰포트 중간 지점이 바뀔 때 즉시 갱신됩니다. (#5132)
- OpenCode 대화가 관리되는 스킬 패키지 내의 참조 파일을 일반 데스크톱 읽기 승인 절차를 통해 다시 읽을 수 있으며, 관련 없는 보호된 경로는 계속 차단됩니다. (#5133)
- 예외가 발생한 Python 셀 이후에 더 이상 Matplotlib 그림이 자동으로 렌더링되지 않으며, 열린 그림은 닫히고 원래 오류가 유지됩니다. (#5125)

## 🙏 감사의 말

- [Discord](https://discord.gg/zxQAYjReRv), [X](https://x.com/aipoch_ai), [Discussions](https://github.com/aipoch/open-science/discussions)에서 팀, 패키지, 연구 영상, 문헌, 에이전트 및 Windows Notebook 문제를 보고해 주신 모든 분께 감사드립니다.
- 팀 공지, 리소스 이벤트 알림 및 실시간 팀 동기화를 기여해 주신 [@ShuangChenyue](https://github.com/ShuangChenyue) 님께 감사드립니다 ([#5134](https://github.com/aipoch/open-science/pull/5134)).
- MiniMax 연구 영상 내레이션 프리셋과 Python 셀 실패 후 자동 그림 캡처 생략을 기여해 주신 [@Windy9796](https://github.com/Windy9796) 님께 감사드립니다 ([#5140](https://github.com/aipoch/open-science/pull/5140), [#5125](https://github.com/aipoch/open-science/pull/5125)).
- 참고문헌 목록의 첨부 파일 미리보기와 PDF 페이지 표시기 동기화를 기여해 주신 [@nasus2002](https://github.com/nasus2002) 님께 감사드립니다 ([#5127](https://github.com/aipoch/open-science/pull/5127), [#5132](https://github.com/aipoch/open-science/pull/5132)).
- 폴더 소개 가져오기, 첨부 파일이 없는 패키지의 인라인 작성기 동작, 작업 공간 전체 패키지 놓기, 유니코드 파일 이름 보존 및 펼칠 수 있는 가져오기 배너를 기여해 주신 [@roxi3906](https://github.com/roxi3906) 님께 감사드립니다 ([#5120](https://github.com/aipoch/open-science/pull/5120), [#5128](https://github.com/aipoch/open-science/pull/5128), [#5126](https://github.com/aipoch/open-science/pull/5126), [#5121](https://github.com/aipoch/open-science/pull/5121), [#5106](https://github.com/aipoch/open-science/pull/5106)).
- 대기 중인 후속 메시지 유지와 실행을 방해하지 않는 폴더 권한 변경을 기여해 주신 [@guch96](https://github.com/guch96) 님께 감사드립니다 ([#5119](https://github.com/aipoch/open-science/pull/5119), [#5086](https://github.com/aipoch/open-science/pull/5086)).
- 카탈로그 새로 고침과 다시 시도 전반에서 첫 프롬프트를 보존해 주신 [@liguohhh](https://github.com/liguohhh) 님께 감사드립니다 ([#5151](https://github.com/aipoch/open-science/pull/5151)).
- 스트리밍 중 렌더러 DOM 관찰 오버헤드를 줄여 주신 [@BobbyLin7](https://github.com/BobbyLin7) 님께 감사드립니다 ([#5061](https://github.com/aipoch/open-science/pull/5061)).
- 메모리 부족 토스트에 컴퓨팅 열기 동작을 추가해 주신 [@cyj1116](https://github.com/cyj1116) 님께 감사드립니다 ([#5129](https://github.com/aipoch/open-science/pull/5129)).
