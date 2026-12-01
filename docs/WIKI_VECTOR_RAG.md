# 在 EasyLearn 使用 Wiki 向量检索

安装 Node.js 22.13 或更新的 22.x 版本和 npm。从仓库根目录安装依赖并构建。

```bash
npm ci
npm run build
```

安装 Ollama，使终端能运行 `ollama`。启动 Ollama 应用或在另一个终端运行 `ollama serve`，然后下载本地 embedding 模型。模型约 1.2 GB，保存在 Ollama 的本机模型目录。 [Ollama 安装](https://ollama.com/download) · [BGE-M3 模型](https://ollama.com/library/bge-m3)

```bash
ollama pull bge-m3
```

使用仓库启动器打开工作台。

```bash
node scripts/easylearn-launcher.mjs --home ./runtime --workspace ./workspace --port 3000
```

打开 [工作台](http://localhost:3000)，在 **设置 → 模型** 添加可调用工具的聊天模型，并保存为默认模型。Ollama 的 BGE-M3 为 Wiki 段落和查询生成向量，所选聊天模型负责复核证据和回答。若使用 OAuth，请在工作台完成登录。聊天模型会收到本次复核的候选段落。

启动器默认开启向量检索，并负责在 `127.0.0.1:11446` 启动本地 Ollama。若该地址已有 Ollama，则使用现有服务。按 Ctrl+C 会停止工作台及此次创建的 Ollama。可用 `INNO_WIKI_OLLAMA_BIN` 指定本机 Ollama 二进制，按需用 `OLLAMA_MODELS` 指定本机模型目录。同样可以指定已有服务地址，或关闭向量检索。

```bash
INNO_WIKI_OLLAMA_URL=http://127.0.0.1:11434 node scripts/easylearn-launcher.mjs --home ./runtime --workspace ./workspace --port 3000
INNO_WIKI_VECTOR=0 node scripts/easylearn-launcher.mjs --home ./runtime --workspace ./workspace --port 3000
```

服务不可用或没有兼容向量时，查询仍可走关键词检索。打开工作台后，已有 Wiki 会在后台补建向量。使用 `--home`、`--data-dir` 和 `--workspace` 可以将测试隔离到新目录。本机配置、身份凭据、原文、会话与索引随运行目录保存。

## 复验

请 Agent 归档一份标题为「计算机网络课程笔记」的 Markdown，包含一节 `## TCP 慢启动`，正文可写「慢启动阶段，TCP 发送方从较小的拥塞窗口开始。收到确认后逐步增大窗口，达到阈值后转入拥塞避免。」等候后台建好索引，开新对话输入 `/wiki TCP 慢启动是什么？`，核对回答中引用的 Wiki 页面和章节。再输入 `/wiki 古典芭蕾是怎么起源的？`，没有对应证据时应直接回答。

在工作台运行期间，可在另一终端执行以下评测。两个检索评测创建各自的临时 Wiki。向量评测直接衡量原始召回，其中包括一条死锁误召校准题。

```bash
node --import tsx scripts/eval-l2-retrieval.ts
INNO_WIKI_OLLAMA_URL=http://127.0.0.1:11446 node --import tsx scripts/eval-l2-vector-retrieval.ts
node --test scripts/easylearn-launcher.test.mjs
```
