# 本院药品组件来源

- `pinyin-pro.js`：复用 max9527555-lgtm/medication-assistant 提交 `6eeaeb9d84036d3b5d8215dd4ad24cd251b9ecd2` 的随包文件，许可见 `PINYIN-LICENSE`。
- `xlsx.full.min.js`：复用同一提交的 SheetJS 随包文件，许可见 `SHEETJS-LICENSE`。
- `../medication/core.js` 与 `crypto.js`：原仓库相同提交的查询、规则核对、Excel 解析和密码加解密实现，未修改。
- `../medication/seed.js`：将原 `seed.json` 的密文封装成静态脚本，使本地文件模式不依赖 fetch。未解密写出药品或规则。

原仓库：https://github.com/max9527555-lgtm/medication-assistant
