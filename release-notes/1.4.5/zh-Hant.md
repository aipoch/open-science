## ✨ 亮點

- **團隊共用的文獻庫。** 登入團隊即可開啟其 **團隊文獻** 庫：建立並整理共享的引用與合集、搜尋與篩選，並保留可還原項目的團隊垃圾桶。你可以將個人文獻庫中的引用連同其 PDF 與選用的共享 AI 總覽一起分享，也能把團隊引用存回個人文獻庫，或連結到某個專案。(#5000)
- **共享的期刊資料集與引用格式。** 團隊管理員可以為全體成員發佈、取代或移除期刊資料集與 CSL 引用格式；成員則可將團隊格式或資料集匯入本機文獻庫。Open-Science 無法使用的已同步格式會在行內特別標註原因，而不是看起來像同步失敗。(#5000)
- **`.science` 套件的互動式 HTML 簡介。** 你可以選擇以 Markdown 或 HTML 作為套件簡介，在沙盒中編輯或上傳含互動圖表、SVG、CSS 與 JavaScript 的 UTF-8 HTML 文件，並開啟格式選擇器旁的說明面板，複製一段提示詞，請智能體整理附件並以確切路徑連結這些附件。(#5006, #5093)
- **更清晰地閱讀已匯入的套件。** 匯入的套件現在會在對話紀錄旁開啟 **會話套件導覽**，顯示簡介、分組後的附件與資源，並把 **開啟對話**、**討論**、重播、研究影片與 **建立副本以繼續** 集中在同一處。在匯出編輯器中，你可以拖曳附件分類來調整順序、建立巢狀層級，或在分類之間移動檔案。(#5059, #5092)
- **研究影片的多語言旁白。** 除了預設的 **本機 Kokoro · 英語** 聲音，你還可以在 **設定 → 模型 → 情境模型 → 語音合成** 中連接相容 Audio Speech 的服務，並為英語、中文、日語、法語、西班牙語、德語、韓語或俄語選擇聲音。儲存前可以先試聽，影片也會以雙語字幕搭配對話語言與旁白語言。(#5096)
- **在智能體的內建瀏覽器中開啟 Open-Science。** 透過 MCP 連接的智能體，現在可以使用有效期短且僅限單次使用的本機連結，在宿主應用程式的內建瀏覽器中開啟首頁、某個工作階段，或模型與 Notebook 設定，無須把登入權杖複製到聊天中。(#5079)
- **更快的文獻選取與更清晰的批次查詢。** 按住 Shift 點擊可選取目前頁面中的一段引用，按住 Ctrl 或 Command 點擊可切換個別列的選取狀態，按右鍵則可對整個選取範圍或單一引用執行操作。批次查詢對話框會將整體數量與個別引用的失敗分開呈現，讓你只重試失敗的項目。(#5090, #5112)

## ⚠️ 範圍與安全

- **與團隊分享會上傳至團隊伺服器。** 分享引用會上傳其書目元資料、經過清理的來源連結、未更動的原始 PDF 檔案——包括嵌入在 PDF 檔案本身的註解——以及你選擇提供的共享 AI 總覽。你的個人閱讀狀態、評分、私人筆記與 Open-Science PDF 註解不會上傳。團隊期刊資料集與引用格式對團隊內所有成員可見，且團隊文獻是桌面版功能。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#sharing-with-a-team-uploads-to-the-team-server)與[資料接收方](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#data-recipients)。(#5000)
- **外部語音服務會接收旁白文字。** 當你為研究影片選擇外部聲音時，設定的服務會接收要朗讀的文字，試聽也會傳送一小段範例；可能會產生費用。遠端語音服務必須使用 HTTPS（僅本機允許 HTTP），且會拒絕重新導向，以免旁白文字與 API 金鑰被轉送到其他主機。之後變更聲音不會為現有影片重新配音。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#research-films-present-a-recorded-session)與[資料接收方](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#data-recipients)。(#5096)
- **內建瀏覽器連結僅限單次使用且有效期短。** 當智能體要求在內建瀏覽器中開啟 Open-Science 時，Core MCP 轉接器會檢查目標，並在本機迴路介面上簽發一個 60 秒內有效的單次使用連結。兌換後取得的 Web 存取權限僅限於簽發該連結的服務執行個體，而瀏覽器導覽由宿主應用程式負責。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#the-local-browser-interface-reaches-local-only-workflows)與[桌面版、預覽與瀏覽器存取](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#desktop-previews-and-browser-access)。(#5079)
- **權限變更在確認期間會採用較嚴格的設定檔。** 相容的 OpenCode 對話現在即使權限設定檔不同，也可以共用一個工作程序。在權限變更尚未確認期間，會套用目前與要求設定檔中較嚴格的那一個；若變更遭拒，則恢復先前的設定檔。受管理的 OpenCode 檔案讀取在放行核准前，會先根據工作階段、輪次與呼叫進行檢查；檢查後實際開啟檔案的最後一步並非原子操作，且並非所有服務商內部的工具呼叫都會經過桌面版中介層。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#a-shared-agent-process-serves-one-project)與[智能體動作與權限](https://github.com/aipoch/open-science/blob/v1.4.5/docs/security.md#agent-actions-and-permissions)。(#5083)
- **HTML 簡介在沙盒中執行，且需要更新後的閱讀器。** HTML 簡介上限為 8 MiB，並在隔離的預覽環境中執行；匯出時只會封裝你選擇的格式。選用 HTML 簡介的套件會宣告這項需求，因此舊版 Open-Science 會提示你更新，而不會在無法閱讀的情況下開啟。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.5/docs/known-limitations.md#an-imported-session-package-is-material-not-authority)與[版本相容性](https://github.com/aipoch/open-science/blob/v1.4.5/docs/compatibility.md#public-interfaces)。(#5006, #5087)

## 🚀 新功能

- **團隊文獻** 庫支援建立與編輯引用、巢狀團隊合集、批次選取、將項目移至 **團隊垃圾桶** 並還原，以及永久刪除。**分享至團隊文獻庫** 會依識別碼比對，因此你可以在檢視衝突後，選擇補齊現有團隊項目的遺漏欄位、保留各自獨立的項目，或以你的變更覆寫。(#5000)
- 分享個人引用時可以一併附上其 PDF 與補充附件，並會依內容為相同檔案去重。你也可以把團隊引用存到個人文獻庫、連結到本機專案，並將本機已填寫的書目欄位同步回對應的團隊項目，而不會更動你的私人閱讀資訊。(#5000)
- 團隊管理員可以發佈、取代與刪除團隊期刊資料集及 CSL 引用格式；成員可以選擇 **匯入至本機** 加以複製。依賴其他格式、或缺少引用與參考文獻區段的格式，會列在行內通知中，讓你瞭解為何無法使用。(#5000)
- 套件簡介編輯器提供 Markdown/HTML 格式選擇器。匯出時只會包含所選的簡介；你可以編輯或以本機檔案取代最大 8 MiB 的 UTF-8 HTML 文件，輸入 `@` 可從套件附件插入連結或圖片。若已儲存的 HTML 簡介超過此上限，仍可下載，也能繼續轉發或建立副本。(#5006)
- 簡介格式選擇器旁的問號說明面板會複製一段包含目前附件路徑的提示詞，讓智能體能分組檔案並撰寫 Markdown 或 HTML 簡介，不必猜測連結目標。(#5093)
- 套件匯出編輯器中的附件分類可以拖曳，在同一分支內調整順序、建立最多四層的巢狀分類、將某個分支的所有檔案移到另一個分類，或選擇 **攤平所有檔案**。(#5059)
- 開啟匯入的 `.science` 套件時，會在中間面板開啟套件簡介，並在右側顯示 **會話套件導覽**，列出套件內的檔案與資源及其安裝狀態。新的附件連結會在中間面板開啟；若檔案已在某個面板中開啟，則會直接切換到該面板。(#5092)
- **設定 → 模型 → 情境模型 → 語音合成 → 語音服務** 接受相容 Audio Speech 的基礎網址（不含語音路徑）、選用的 API 金鑰，以及多組模型、聲音 ID 與聲音語言的組合。**試聽** 會在儲存前播放範例，而選定的聲音會套用到所有三個研究影片播放器中的新影片。(#5096)
- 研究影片在撰寫劇本時現在會偵測對話的主要語言，並以雙語字幕將其與旁白語言搭配呈現——對話語言顯示在朗讀文字上方；若兩者相同，則只顯示旁白文字。若翻譯在一次修正後仍未完整，影片會保留旁白及其對應的字幕。(#5096)
- Core MCP 提供 `open_in_builtin_browser`，可用於首頁、專案工作階段、**模型** 設定與 **Notebook 執行環境**。具備內建瀏覽器的宿主應用程式（例如 Codex Desktop 與 Doubao Work）可以直接就地開啟本機介面，其他宿主則維持使用系統瀏覽器的流程。(#5079)
- 在文獻表格中，按住 Shift 點擊核取方塊或列，可依顯示順序選取一段範圍；按住 Ctrl 或 Command 點擊可切換單列選取狀態；在列上按右鍵會開啟快速選單，顯示選取數量、複製標題、DOI 或格式化引用，或執行匯出操作。按 Escape 會先關閉選單，再清除選取。(#5090)

## 🔧 改進

- 批次查詢對話框會顯示精簡的結果摘要，列出總計、待審閱、已完成、已略過、待處理與失敗的引用數量。即使其他來源失敗，可用的 PDF 候選項目仍可繼續審閱；無法使用來源的細節會收合在展開項目內，**重試** 只會重新執行符合資格的失敗引用，而 **重新檢索** 則改為次要操作。(#5112)
- 設定、預覽、對話與文獻中的情境指引、可復原錯誤與啟動阻礙，現在採用一致的提示版面：主要的復原操作排在最前，技術細節則保持收合。(#5027)
- 提示詞中的行內圖片現在改依像素面積估算，而不是依 Base64 文字長度估算，因此含有多張圖片的訊息不會再在請求送出前就被判定超出 token 預算而遭拒絕。請求的位元組大小會另外對照通訊協定上限追蹤。(#5107)
- 從特定檔案上傳開始的任務或訊息，現在會記錄其使用的確切上傳版本。即使之後又上傳了該檔案的新版本，**重試**、編輯後重新傳送以及訊息預覽仍會沿用該版本。(#5094)
- 沿用或指定固定模型的 CodeBuddy 審查者，現在會在獨立的程序中執行，不再與你正在使用的對話爭搶資源，並會等工作階段的工具就緒後才開始。登入後，CodeBuddy 模型清單會從已登入的帳號重新整理，而不是沿用登入前的快取。(#5103, #5111)
- CodeBuddy 智能體現在可以透過資源中心的 **自訂** 功能，使用共用的 Notebook 服務來撰寫、編輯與發佈技能。(#5113)
- 在為匯入的 `.science` 套件建立副本後，智能體會在每一輪得知套件附件的名稱，因此不會再把空白的專案上傳清單誤認為空套件。(#5089)

## 🐛 錯誤修正

- 變更對話的權限設定檔現在會傳達給服務商、待處理的 Notebook 請求以及正在啟動的子智能體；在變更尚未生效期間會強制執行較嚴格的設定檔，而委派的核准也會根據父對話重新檢查。(#5083)
- 較早發出的團隊請求若延遲回報身分驗證失敗，不再會登出已經重新整理連線的狀態。關閉委派問題卡片不再會覆寫另一個視窗已儲存的回答，而在兩個視窗中編輯書籤筆記也不再會默默覆蓋較新的文字。(#5080)
- 為匯入的工作階段建立副本時，會保留其繼承的網路調研——搜尋、連結的來源、服務商摘要與擷取的文字——因此再次建立副本仍然會帶著這些證據。(#5067)
- Windows PowerShell 儲存格逾時後，清理其 Shell 不再會阻擋任何專案中的新 Python 或 R 核心；在回報重新啟動成功之前，也會給予監督程序時間確認其內部程序群組已結束。(#5104, #5110)
- 選取智能體無法提供的模型或未安裝的智能體時，現在會引導你前往對話的模型選擇器或 **智能體** 設定，並提供復原指引，而不是只提供 **回報錯誤**。(#5108)
- 即使伺服器回傳 HTTP 錯誤狀態，來源預覽現在仍會顯示已傳回的網頁，因此出版商的人機驗證表單仍可正常使用；PDF 文件也會在內建 PDF 檢視器中開啟，而不是顯示空白面板。(#5109)
- Codex 訂閱的網頁擷取呼叫若為未使用的欄位傳送空白佔位值，現在會被接受，不會在擷取網頁前就驗證失敗。(#5100)
- 格式錯誤的 Pinggy Pro 權杖會在儲存或使用前被拒絕，且登入引數會分開傳遞，因此無法改變 SSH 解讀通道目的地的方式。(#5101)
- 返回專案時會還原先前儲存的預覽分頁，並回收收合面板留下的寬度；**Cmd/Ctrl+W** 則會關閉目前聚焦的對話分頁，不再略過它。(#5085)

## 🙏 致謝

- 感謝大家在 [Discord](https://discord.gg/zxQAYjReRv)、[X](https://x.com/aipoch_ai) 與 [Discussions](https://github.com/aipoch/open-science/discussions) 回報文獻、套件、研究影片、智能體與 Windows Notebook 相關的問題。
- 感謝 [@ShuangChenyue](https://github.com/ShuangChenyue) 貢獻團隊文獻庫、從個人分享到團隊與同步功能，以及共享的期刊資料集與引用格式 ([#5000](https://github.com/aipoch/open-science/pull/5000))。
- 感謝 [@bobo-xxx](https://github.com/bobo-xxx) 貢獻在宿主應用程式的內建瀏覽器中開啟 Open-Science ([#5079](https://github.com/aipoch/open-science/pull/5079))。
- 感謝 [@Windy9796](https://github.com/Windy9796) 貢獻可設定的語音服務與研究影片的多語言旁白 ([#5096](https://github.com/aipoch/open-science/pull/5096))。
- 感謝 [@roxi3906](https://github.com/roxi3906) 貢獻套件的 HTML 簡介、可拖曳的附件分類、匯入套件的工作區導覽與附件提示詞輔助功能，以及跨副本保留網路證據、還原已儲存的面板，並統一復原提示 ([#5006](https://github.com/aipoch/open-science/pull/5006), [#5059](https://github.com/aipoch/open-science/pull/5059), [#5092](https://github.com/aipoch/open-science/pull/5092), [#5093](https://github.com/aipoch/open-science/pull/5093), [#5067](https://github.com/aipoch/open-science/pull/5067), [#5085](https://github.com/aipoch/open-science/pull/5085), [#5087](https://github.com/aipoch/open-science/pull/5087), [#5027](https://github.com/aipoch/open-science/pull/5027))。
- 感謝 [@nasus2002](https://github.com/nasus2002) 貢獻文獻中的範圍選取與依選取狀態調整的列操作，以及更清晰的批次查詢結果與重試功能 ([#5090](https://github.com/aipoch/open-science/pull/5090), [#5112](https://github.com/aipoch/open-science/pull/5112))。
- 感謝 [@wen2zhou](https://github.com/wen2zhou) 貢獻保留確切的上傳版本、考量圖片的 token 估算、網頁擷取中的空白佔位值支援，以及在清理 Shell 時維持 Windows 核心的回應能力 ([#5094](https://github.com/aipoch/open-science/pull/5094), [#5107](https://github.com/aipoch/open-science/pull/5107), [#5100](https://github.com/aipoch/open-science/pull/5100), [#5104](https://github.com/aipoch/open-science/pull/5104), [#5110](https://github.com/aipoch/open-science/pull/5110))。
- 感謝 [@liguohhh](https://github.com/liguohhh) 貢獻讓智能體得知副本套件附件的改進 ([#5089](https://github.com/aipoch/open-science/pull/5089))。
