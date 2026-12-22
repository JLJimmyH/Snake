# Snake Note

手寫無限畫布、無限層頁面。[線上開啟](https://jljimmyh.github.io/Snake/)

<img src="docs/images/hero.png" width="640" alt="桌機與手機畫面">

<table><tr>
<td width="33%"><img src="docs/images/draw.gif" alt="寫"></td>
<td width="33%"><img src="docs/images/select.gif" alt="選取・套索"></td>
<td width="33%"><img src="docs/images/erase.gif" alt="擦"></td>
</tr></table>

## 功能

- 儲存：瀏覽器本機。左上角筆記本名稱 → 存到 Drive／匯出 zip
- 文字框：Markdown、程式碼區塊（上色、一鍵複製）、`mermaid` 流程圖
- 打字時：拖曳空白處平移畫布；左右把手調寬度
- 對齊：多選 → 對齊選單；拖曳時吸附參考線（導覽列可關）
- 複製：右鍵複製選取物件，可貼給 ChatGPT／Claude；AI 回的 JSON 可貼回畫布

## 快捷鍵

| 鍵 | 功能 |
|---|---|
| <kbd>V</kbd> <kbd>L</kbd> <kbd>P</kbd> <kbd>H</kbd> <kbd>E</kbd> <kbd>T</kbd> | 工具 |
| <kbd>Ctrl</kbd>+<kbd>Z</kbd> / <kbd>Y</kbd> | 復原／重做 |
| <kbd>Ctrl</kbd>+<kbd>S</kbd> | 存到 Drive |
| <kbd>M</kbd> | 小地圖 |
| <kbd>Alt</kbd>（拖曳時按住） | 暫停吸附 |

## 開發

`python server.py`・[協作設定](collaboration/README.md)・[Drive 設定](docs/GOOGLE_DRIVE_SETUP.md)
