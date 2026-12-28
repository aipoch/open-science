## ✨ 亮點

- **在訊息中心掌握團隊動態。** 登入團隊後，訊息鈴鐺會新增 **團隊** 分頁，用於顯示組織公告、新上傳的團隊技能與共享的團隊案例，以及已安裝團隊技能的可用更新或移除通知。新動態送達時會即時顯示快顯提示，並透過即時串流保持輕量同步。(#5134)
- **可離線開啟的可編輯 3D 場景。** 內建的 3D Assets 技能現在會使用 JavaScript 工具，根據你工作階段中確切的產物版本、附件與 Notebook 結果，建立獨立的互動式場景。你可以發佈經過審閱的圖表、表格與 3D 模型，並連結到論文章節或影片提示點，再以單一可離線執行的 HTML 閱讀器分享。(#5152)
- **研究影片旁白的 MiniMax 音色。** 在 **設定 → 模型 → 情境模型 → 語音合成 → 語音服務** 中選擇 **MiniMax**，即可為中國或全域區域設定 Speech 2.8 HD 或 Turbo 音色，無須手動輸入 API 端點。你可以從精選預設中挑選，或輸入自訂音色 ID，並在儲存前試聽範例；預設仍維持使用本機英文旁白。(#5140)
- **直接在文獻清單中預覽參考文獻附件。** **文獻** 清單的每一列現在都提供 **PDF** 控制項與迴紋針控制項，並將非 PDF 檔案分組到 **表格**、**圖片** 與 **其他檔案** 中；當同一篇參考文獻有多個檔案時，會顯示檔案數量並提供選擇器。(#5127)
- **更順暢的 `.science` 套件製作與匯入。** 將含有 `introduction.md` 或 `introduction.html` 的資料夾拖曳到匯出編輯器中即可設定套件簡介；將 `.science` 檔案拖放到工作區的任何位置即可匯入；對於沒有附件索引的套件，還可以直接在輸入框中使用 **討論**、查看回放、研究影片或 **建立副本以繼續**。(#5120, #5121, #5128)
- **更多模型與圖片選擇。** **GPT-6.3 Astra** 現已加入 Vectrust、OpenCode Zen、OpenRouter 與 Requesty 的閘道預設清單；**Hy-Image-3.5** 則可透過 Tencent TokenHub 在中國與國際區域進行圖片生成與編輯。(#5136, #5135)

## ⚠️ 範圍與安全性

- **團隊公告與資源通知來自你的團隊伺服器。** **團隊** 分頁會以經過清理的 Markdown 顯示團隊管理員發佈的公告——不會算繪原始 HTML，外部圖片僅透過不含來源網址（referrer）的 HTTPS 載入，連結則會以 `noopener noreferrer` 開啟。通知狀態僅保存在目前團隊工作階段的記憶體中；若用戶端連接的是較舊版本的團隊伺服器，也會順利退回相容模式。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#team-announcements-and-resource-notices-come-from-your-team-server)與[資料接收方](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#data-recipients)。(#5134)
- **外部語音與圖片服務會接收其處理的內容。** 選擇 MiniMax 音色會將旁白文字（或一小段試聽範例）傳送到所選的中國或全域端點，且可能產生服務商費用；切換區域時絕不會自動跨區域重試。**Hy-Image-3.5** 會將生成提示詞與來源圖片傳送到 Tencent TokenHub。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#local-first-storage-does-not-prevent-external-disclosure)與[資料接收方](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#data-recipients)。(#5140, #5135)
- **撤銷或縮減資料夾授權不會停止執行中的核心。** 移除共享資料夾的存取權限或將其切換為唯讀後，新工作會立即套用變更，但執行中的 Notebook 在結束之前仍可保留原有的檔案存取權。若 Notebook 目前閒置，你可以從 Notebook 工具列的警告提示重新啟動受影響的 Notebook 以套用新權限；重新啟動會清除即時變數，但會保留已儲存的檔案與結果。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#revoking-a-folder-grant-does-not-stop-running-kernels)與[程式碼與 Notebook 執行](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#code-and-notebook-execution)。(#5086)
- **產生的 3D 場景會在離線狀態下執行腳本。** 獨立的 3D 場景是一份執行內嵌 JavaScript 的 HTML 文件，且只會讀取封裝在其中的證據資料。試算表與 CSV 輸入上限為 8 MiB（XLSX 解壓後為 32 MiB），預覽與交付的場景都會強制執行離線政策。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#extensions-and-remote-work-retain-their-granted-authority)與[智能體動作與權限](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#agent-actions-and-permissions)。(#5152)
- **執行階段能力檢查會執行一次本機模擬輪次。** 在共用 OpenCode 工作程序、啟動外部 CodeBuddy CLI 或委派給 Codex 之前，Open-Science 會以本機迴路模型探測實際的可執行檔，驗證其工具與權限行為；無法辨識的工具結構會採取預設拒絕。作業系統路徑檢查可降低替換競態，但無法讓可執行檔的啟動成為原子操作。請參閱[已知限制](https://github.com/aipoch/open-science/blob/v1.4.6/docs/known-limitations.md#a-shared-agent-process-serves-one-project)與[智能體動作與權限](https://github.com/aipoch/open-science/blob/v1.4.6/docs/security.md#agent-actions-and-permissions)。(#5131, #5145, #5148)

## 🚀 新功能

- 訊息鈴鐺新增 **團隊** 分頁，為 **公告** 與 **已安裝技能** 顯示未讀徽章，提供資源中心內新團隊技能與共享團隊案例的深層連結，並為已安裝的團隊技能標示更新或 **已自團隊下架** 狀態，同時保留你的本機檔案。(#5134)
- 團隊連線在伺服器暫時中斷時會保留你的工作階段，不會因暫時性的網路、逾時、速率限制或 5xx 重新整理錯誤而登出；連線恢復後也會自動重新同步。(#5134)
- 3D Assets 技能會準備固定版本的 JavaScript 工作區，內含 3D 匯出、可逆姿態、空間輔助工具與 CC0/MIT 材質預設；你可以將展品連結到論文章節、影片提示點、圖表與已儲存的 Notebook 輸出，並匯出獨立的離線 HTML 場景。(#5152)
- **設定 → 模型 → 情境模型 → 語音合成 → 語音服務** 新增適用於 **中國** 與 **全域** 的 **MiniMax** 預設（`speech-2.8-hd` 與 `speech-2.8-turbo`），支援八種語言的精選音色與 **自訂音色 ID** 選項；切換區域時會保留相容的音色，並清除特定區域的憑證與私人音色 ID。(#5140)
- 在 **文獻** 參考文獻清單中，附件欄會直接開啟單一 PDF；若有多個 PDF，則顯示 **PDF (n)** 選擇器；並可透過迴紋針控制項將非 PDF 檔案分組到 **表格**、**圖片** 與 **其他檔案** 之下，同時保留補充資料標記。(#5127)
- 套件簡介編輯器會辨識拖放或所選資料夾最上層的 `introduction.md` 與 `introduction.html`，自動切換到對應格式；若兩者同時存在，則使用目前草稿的格式，並略過巢狀目錄中的簡介且顯示提示。(#5120)
- **GPT-6.3 Astra** 加入 Vectrust（Chat Completions 與 Responses）、OpenCode Zen（Responses）、OpenRouter 與 Requesty 的閘道預設，支援圖片輸入與可調整的推理強度層級。(#5136)
- 圖片服務可透過 Tencent TokenHub（**中國** 或 **國際**）連接 **Hy-Image-3.5** 以生成與編輯單張圖片，並在下載前將簽署的 HTTP 圖片連結升級為 HTTPS。(#5135)
- 記憶體不足的快顯提示現在提供 **開啟運算** 操作，並附上精簡的 CPU 與記憶體取樣；點擊後會在工作區開啟運算預覽，或在首頁開啟側邊面板的處理程序監控。(#5129)

## 🔧 改進

- 撤銷共享資料夾或將其切換為 **唯讀** 時會立即儲存，不再因執行中的 Notebook 程序而阻塞；Notebook 工具列會標記受影響的工作階段，並在閒置時讓你 **重新啟動這個 Notebook**。(#5086)
- **立即傳送** 會讓佇列列保持精簡；當必須先完成目前這一輪時，會短暫顯示 **本次執行結束後傳送**。尚未確認送達的訊息會保留 **複製訊息** 與 **移除** 操作，同時隱藏目前無法使用的傳送與編輯控制項。(#5163)
- 沒有附件索引的已匯入套件，會在唯讀輸入框中顯示 **討論**、**查看回放**、研究影片與 **建立副本以繼續**，不再開啟空白的導覽窗格。(#5128)
- 從 `.science` 套件預覽匯入資源時，改用可展開的警告橫幅，將重新整理、信任、衝突與重試的狀態回饋集中在同一處。(#5106)
- 串流對話與工具提示減少了主執行緒的 DOM 掃描：原本常駐的全文件變動觀察器，已改為針對覆疊層、程式碼區塊與圖表使用淺層或限定範圍的觀察器。(#5061)
- 設定與行動裝置連線面板共用同一份已確認的遠端存取狀態；方向鍵可在各種分享模式之間移動而不會立即啟用；剪貼簿寫入失敗時則會顯示可選取的連結。(#5142)
- 研究影片撰寫時，只有在設定的官方服務商明確支援關閉思考模式的情況下，才會在 Claude Messages 回應為空時重試，避免在無法變更請求的閘道上產生第二次計費請求。(#5147)

## 🐛 問題修復

- 透過 MCP HTTP 連接 Codex app-server 時，每個工作階段 ID 會維持單一工作階段傳輸，因此初始化後的交握與後續工具呼叫不再因傳輸已關閉而失敗。(#5168)
- 若即時問題請求消失，但持久化問題仍在等待回答，輸入框會為進行中的執行還原問題面板，不再讓對話卡在「等待你的回答」狀態。(#5169)
- 首次傳送期間若發生目錄重新整理或延遲讀取，不再會遺失可見的回覆、在停止或重試時留下空白的重複訊息，也不會在不同工作階段之間混用草稿與上傳檔案。(#5151)
- 使用 **立即傳送** 傳送的排隊追問，會在下一則訊息被接收之前先提交到對話分支，避免停止執行中的任務後出現分支已變更的錯誤。(#5119)
- 在 Windows 上，Notebook Shell 命令若逾時、結束或在清理期間被停止，其執行狀態、結束代碼、擷取的輸出與檔案證據都能在歷史紀錄與智能體交付中保留。(#5156)
- 點擊 PDF 中的連結後返回，不再會還原先前過期的捲動位置；已核准的 OpenCode 交接不再沿用已取消的傳送嘗試；封裝版 Mac 應用程式的啟動探測則會在資料夾授權追蹤就緒後才執行。(#5144)
- 非 ASCII 檔名（例如中文的 CSV 或 `.science` 檔名）在上傳、預覽與套件傳輸過程中都會完整保留，不再變成底線；同時也為受影響的舊上傳檔案提供安全復原。(#5126)
- 在文獻的「全選符合項目」選取狀態下，取消勾選部分勾選的標題列核取方塊時，只會移除目前可見的列，不會更動其他頁面的選取與排除項目。(#5143)
- PDF 閱讀器的目前頁碼指示器在快速捲動時，以及頁面載入高度改變可視區域中點時，都會立即更新。(#5132)
- OpenCode 對話重新可以透過正常的桌面版讀取核准流程，讀取受管理技能套件內的參考檔案，同時仍封鎖無關的受保護路徑。(#5133)
- Python 儲存格擲出例外狀況後，不再會自動算繪 Matplotlib 圖表；已開啟的圖表會被關閉，並保留原始錯誤訊息。(#5125)

## 🙏 致謝

- 感謝大家在 [Discord](https://discord.gg/zxQAYjReRv)、[X](https://x.com/aipoch_ai) 與 [Discussions](https://github.com/aipoch/open-science/discussions) 回報團隊、套件、研究影片、文獻、智能體與 Windows Notebook 相關的問題。
- 感謝 [@ShuangChenyue](https://github.com/ShuangChenyue) 貢獻團隊公告、資源事件通知與即時團隊同步 ([#5134](https://github.com/aipoch/open-science/pull/5134))。
- 感謝 [@Windy9796](https://github.com/Windy9796) 貢獻 MiniMax 研究影片旁白預設，以及 Python 儲存格失敗後略過自動圖表擷取 ([#5140](https://github.com/aipoch/open-science/pull/5140), [#5125](https://github.com/aipoch/open-science/pull/5125))。
- 感謝 [@nasus2002](https://github.com/nasus2002) 貢獻參考文獻清單的附件預覽，以及保持 PDF 頁碼指示器同步 ([#5127](https://github.com/aipoch/open-science/pull/5127), [#5132](https://github.com/aipoch/open-science/pull/5132))。
- 感謝 [@roxi3906](https://github.com/roxi3906) 貢獻資料夾簡介匯入、無附件套件的輸入框行內操作、全工作區套件拖放、Unicode 檔名保留與可展開的匯入橫幅 ([#5120](https://github.com/aipoch/open-science/pull/5120), [#5128](https://github.com/aipoch/open-science/pull/5128), [#5126](https://github.com/aipoch/open-science/pull/5126), [#5121](https://github.com/aipoch/open-science/pull/5121), [#5106](https://github.com/aipoch/open-science/pull/5106))。
- 感謝 [@guch96](https://github.com/guch96) 貢獻排隊追問的持久化與不中斷執行的資料夾權限變更 ([#5119](https://github.com/aipoch/open-science/pull/5119), [#5086](https://github.com/aipoch/open-science/pull/5086))。
- 感謝 [@liguohhh](https://github.com/liguohhh) 貢獻在目錄重新整理與重試時保留首則提示詞 ([#5151](https://github.com/aipoch/open-science/pull/5151))。
- 感謝 [@BobbyLin7](https://github.com/BobbyLin7) 貢獻降低串流期間算繪程序的 DOM 觀察開銷 ([#5061](https://github.com/aipoch/open-science/pull/5061))。
- 感謝 [@cyj1116](https://github.com/cyj1116) 貢獻記憶體壓力快顯提示上的開啟運算操作 ([#5129](https://github.com/aipoch/open-science/pull/5129))。
