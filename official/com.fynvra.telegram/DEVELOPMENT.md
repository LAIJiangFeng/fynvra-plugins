# 开发

源码在 `src/`（TypeScript），`dist/` 是提交到仓库的编译产物（ESM、未压缩、保留注释），`host.main` 指向 `dist/index.js`。运行时只用 Node 内置模块，没有 npm 依赖。

重新编译（借用 Fynvra 仓库自带的 TypeScript 与 `@types/node`，在注册表仓库根目录执行）：

```bash
node ../fynvra/node_modules/typescript/bin/tsc -p official/com.fynvra.telegram --typeRoots ../fynvra/node_modules/@types
```

改完源码后要重新编译并一起提交 `dist/`；编译后 `git status` 应当没有 `dist/` 的额外改动。

本地联调：用开发版 Fynvra 打开「设置 → 插件 → 添加本地 Fynvra 插件（开发）」，选择 `official/com.fynvra.telegram` 目录。
