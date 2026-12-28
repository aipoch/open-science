## ✨ 亮點

- **煥然一新的首次啟動設定。** 全新安裝會以聚焦的歡迎動畫開場，接著引導你連接提供者、進行選擇性的進階設定，最後以單一的就緒確認結束。（#4354）
- **在長專案中更快找到工作階段。** 工作階段側邊欄新增全部收合/展開、依最近更新或數字標題排序，以及可分別匹配匯入來源與其延續的標題搜尋。（#4787）
- **更快、更強的 PDF 閱讀器。** 用 Cmd/Ctrl+F 搜尋你選取的文字——包括跨行折行的詞組——密集頁面渲染更快，圖表與模型管理現在也可透過遠端網頁存取使用。（#4738、#4751、#4740、#4769）
- **已儲存的模型目的地可與 Notebook 共享。** 儲存已驗證、使用遠端 HTTP 基底 URL 的自訂提供者，會同時授予 Agent 與 Notebook 程式碼對該目的地的存取權，並附上明文警告與明確的撤銷機制。（#4473）

## ⚠️ 範圍與安全

- **使用遠端 HTTP 基底 URL 的自訂提供者現在可延伸至 Notebook 程式碼。** 儲存已驗證、基底 URL 為遠端 HTTP 的自訂提供者，會將該協定、主機與埠號的存取權授予 Agent 的模型傳輸與 Notebook 程式碼——連線表單會警告憑證與模型流量以明文傳輸。測試候選連線僅授予該次探測的存取權；刪除提供者或變更其 URL 後，舊目的地會保留為一般項目，你可在 **Agent 與 Notebook 網路**下明確移除。建議使用 HTTPS 端點，並在透過已儲存的目的地傳送敏感工作前先行檢視。請參閱[資料接收方](https://github.com/aipoch/open-science/blob/v1.4.0/docs/security.md#data-recipients)。（#4473）

## 🚀 新功能

- 首次啟動導覽改以歡迎動畫為核心，引導你連接提供者（提供可行的驗證路徑）、進行選擇性的進階設定（資料位置、Agent 與 Notebook），最後以單一的就緒確認結束——具備受保護的略過行為，並為所有支援的語系提供本地化文案。（#4354）
- 工作階段側邊欄新增**全部收合/展開**、**檢視選項**（依最近更新（最新優先）或依語系感知的數字標題順序）與**標題搜尋**；匯入來源排在其延續之前，可見群組決定前九個工作階段捷徑。（#4787）
- PDF 閱讀器的搜尋可從**目前選取內容**開始：選取單字或單行詞組後按 Cmd/Ctrl+F，即可在原始 PDF、翻譯後 PDF 或翻譯側邊欄中搜尋，沿用既有的匹配醒目提示與按 Enter 前進的行為。（#4738）
- PDF 搜尋現在**能找到跨行折行的詞組**，來源中被換行截斷的術語仍能匹配。（#4751）
- 遠端網頁工作階段現可透過與桌面版相同的控制項使用 PDF 閱讀器的**圖表擷取與模型管理**——擷取、取消、OCR 語言選擇與快取清除——取消操作僅限於發出請求的工作階段。（#4769）
- 儲存使用遠端 HTTP 基底 URL 的自訂提供者時，可在嚴格與寬鬆網路模式下**將該目的地與 Notebook 程式碼共享**，與 Agent 的模型傳輸並行。（#4473）

## 🔧 改進

- 密集 PDF 頁面渲染更快，改善圖表密集的論文的捲動與縮放體驗。（#4740）
- 工作階段套件傳輸的 I/O 更少，桌面版匯入也更簡單。（#4773）
- 工作階段日誌改為漸進式附加實體 ID，降低長工作階段的寫入成本。（#4630）
- 大型靜態影像在傳送前會先調整大小，讓附件維持在模型限制內，無需手動準備。（#4747）

## 🐛 錯誤修正

- 探索到的 Anthropic 模型再次回報其上下文視窗。（#4763）
- Notebook 穩健性：核心可在先前的清理仍擱置時復原，審查 Run 保留其執行脈絡並記錄追蹤拒絕。（#4734、#4746）
- 工作階段計畫優先採用明確決策而非舊版核准狀態，因此復原的計畫會反映你的實際選擇。（#4782）
- Codex 在 ACP 寫入器交接前釋放閒置執行緒，避免寫入器轉換卡住。（#4730）
- 遠端瀏覽器上傳改用更小的區塊，讓受限連線下的傳輸更可靠。（#4776）
- Linux：Secret Service 探測失敗會診斷出可採取行動的細節，Notebook 記憶體政策保留原樣的 cgroup 成員路徑。（#4728、#4788）
- Windows：更新通知不再隱藏在標題列下方。（#4723）
- CLI 產物請求會遵循設定的逾時覆寫。（#4722）
- 設定還原了動畫更新按鈕，研究影片旁白不再閃現工作者主控台。（#4732、#4742）

## 🙏 致謝

- 感謝大家在 [Discord](https://discord.gg/zxQAYjReRv)、[X](https://x.com/aipoch_ai) 與 [Discussions](https://github.com/aipoch/open-science/discussions) 回報首次啟動、PDF 閱讀器與 Notebook 相關的問題。
- 感謝 [@roxi3906](https://github.com/roxi3906) 貢獻煥然一新的首次啟動設定與 Notebook 模型目的地共享（[#4354](https://github.com/aipoch/open-science/pull/4354)、[#4473](https://github.com/aipoch/open-science/pull/4473)）。
- 感謝 [@nasus2002](https://github.com/nasus2002) 貢獻基於選取內容的 PDF 搜尋與跨行詞組匹配（[#4738](https://github.com/aipoch/open-science/pull/4738)、[#4751](https://github.com/aipoch/open-science/pull/4751)）。
- 感謝 [@Windy9796](https://github.com/Windy9796) 貢獻更快的密集 PDF 渲染（[#4740](https://github.com/aipoch/open-science/pull/4740)）。
- 感謝 [@fengdwx](https://github.com/fengdwx) 貢獻漸進式工作階段日誌寫入（[#4630](https://github.com/aipoch/open-science/pull/4630)）。
- 感謝 [@cyj1116](https://github.com/cyj1116) 貢獻 Windows 更新通知修正與 CLI 逾時覆寫（[#4723](https://github.com/aipoch/open-science/pull/4723)、[#4722](https://github.com/aipoch/open-science/pull/4722)）。
- 感謝 [@wen2zhou](https://github.com/wen2zhou) 貢獻清理擱置期間的 Notebook 核心復原（[#4734](https://github.com/aipoch/open-science/pull/4734)）。
- 感謝 [@daanveer-tech](https://github.com/daanveer-tech) 貢獻 README 基準文件（[#4753](https://github.com/aipoch/open-science/pull/4753)）。
