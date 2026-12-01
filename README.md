# EasyLearn Agent

[English](./README.en.md)

EasyLearn Agent 是一个在本机运行的大学课程学习助手。平时用它读课件、问问题，考试前可以把复习资料压成一份可打印的速查表。

- **课件问答**。上传讲义或课件，直接就里面的概念和例题提问。后续对话可以参考学习者画像和相关历史记录。
- **课程 Wiki**。把要长期保留的资料归档到 Wiki。复习时按问题检索相关段落，并查看出处。
- **复习速查表**。上传 PDF、PPTX 或 DOCX，指定考试范围和页数上限。系统会结合可用的学习记录整理重点，生成可继续修改的 Markdown，并在排版、检查页数后提供 PDF 下载。

## 在浏览器里使用

准备 Node.js 22（建议 22.13 或更新的 22.x 版本）、npm 和一个可用的聊天模型。导出 PDF 还需要 Chrome 或 Chromium。

在终端运行以下命令。

```bash
git clone https://github.com/nnnaomisong/EasyLearn_agent.git
cd EasyLearn_agent
npm install
npm run build
npm run server -- --home ./runtime --workspace ./workspace --port 3000
```

1. 浏览器打开 [http://localhost:3000](http://localhost:3000)。
2. 打开 **设置 → 模型**，添加模型提供方，按需填写 API Key，选定默认模型。
3. 想问课件内容，在对话里上传文件后提问。想做速查表，在侧栏打开 **Cheat Sheet**，上传资料并填写考试范围和打印要求。

在终端按 `Ctrl+C` 停止服务。可用 `CHEAT_SHEET_CHROME` 指定浏览器可执行文件。其他配置见 [快速开始](./QUICKSTART.md)。

课程 Wiki 的本地向量检索、启动器和评测步骤见 [Wiki 向量检索](./docs/WIKI_VECTOR_RAG.md)。

## 项目来源

本项目由 [nnnaomisong](https://github.com/nnnaomisong) 维护，复用了 [Inno Agent](https://github.com/hhyqhh/inno-agent) 的 Agent Runtime 和三层记忆，并在此基础上开发了 Cheat Sheet 制作流程。见 [MIT 许可证](./LICENSE)。
