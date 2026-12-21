# 开发

源码在 `src/`（TypeScript），`dist/` 是提交到仓库的编译产物（ESM、未压缩、保留注释），`host.main` 指向 `dist/index.js`。运行时依赖只有官方 SDK `@larksuiteoapi/node-sdk`（版本固定为确切版本号，lockfile 一起提交）。SDK 不含原生 `.node` 模块，安装后约 40 MB。

安装依赖并编译（借用 Fynvra 仓库自带的 TypeScript 和 `@types/node`，在注册表仓库根目录执行）：

```bash
npm ci --ignore-scripts --prefix official/com.fynvra.feishu
node ../fynvra/node_modules/typescript/bin/tsc -p official/com.fynvra.feishu --typeRoots ../fynvra/node_modules/@types
```

改完源码后要重新编译，并把 `dist/` 一起提交。`node_modules/` 不要提交。

本地联调：先在插件目录执行 `npm ci --ignore-scripts`，再用开发版 Fynvra 打开「设置 → 插件 → 添加本地 Fynvra 插件（开发）」，选择 `official/com.fynvra.feishu` 目录。本地添加和「从源目录重新复制」会把 `node_modules/` 一起复制过去。市场构建会按 lockfile 用 `npm ci --omit=dev --ignore-scripts` 安装依赖再打包。
