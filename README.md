# Snake Note

手寫無限畫布、無限層頁面。[線上開啟](https://jljimmyh.github.io/Snake/)

<img src="docs/images/hero.png" width="640" alt="桌機與手機畫面">

<table><tr>
<td width="33%"><img src="docs/images/draw.gif" alt="寫"></td>
<td width="33%"><img src="docs/images/select.gif" alt="選取・套索"></td>
<td width="33%"><img src="docs/images/erase.gif" alt="擦"></td>
</tr></table>

## 功能

- 儲存：瀏覽器本機。右上角的儲存狀態 → 存到 Drive／下載 zip
- 文字框：Markdown、程式碼區塊（上色、一鍵複製）、`mermaid` 流程圖
- 打字時：拖曳空白處平移畫布；左右把手調寬度，字的大小不變
- 一組：手機上接連新增的東西自動成一組。點一下選整組，再點一下選其中一個；點空白處結束這一組；選到東西時新增的會加到它那一組
- 手機長按：按住出現選單，移動手指就是搬移
- 底紋：設定 → 點點、橫線、方格、空白，顏色可選
- 對齊：多選 → 對齊選單；拖曳時吸附參考線（導覽列可關）
- 複製：右鍵複製選取物件，可貼給 ChatGPT／Claude；AI 回的 JSON 可貼回畫布

## 快捷鍵

| 鍵 | 功能 |
|---|---|
| <kbd>V</kbd> <kbd>L</kbd> <kbd>P</kbd> <kbd>H</kbd> <kbd>E</kbd> <kbd>T</kbd> | 工具 |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Y</kbd> | 復原／重做 |
| <kbd>Ctrl</kbd>+<kbd>S</kbd> | 存到 Drive |
| <kbd>M</kbd> | 小地圖 |
| <kbd>Ctrl</kbd>+點選 | 多選（<kbd>Shift</kbd> 也可以） |
| <kbd>Ctrl</kbd>+<kbd>G</kbd>／<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> | 群組／解散 |
| <kbd>Alt</kbd>（拖曳時按住） | 暫停吸附 |

## 開發

`python server.py`・[Drive 設定](docs/GOOGLE_DRIVE_SETUP.md)

同一份程式部署到自己的 Cloudflare，會多出雲端筆記本：整本同步、多人同時編輯、離線可用，只有名單上的人能登入。見 [docs/CLOUD.md](docs/CLOUD.md)
