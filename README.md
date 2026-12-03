# 道路管线回填后的沉降复测与车道开放

## 现场口径

patches 是回填带及各车道交叠。gauges 的 datum、lanes、load 单列，level 为合成位移范围。references 的 moved 会改变旧基准适用。traffic 的 issued 是已发凭据，barrier-removed 来自道路岗位，lanesOpen 表示实际允许的范围，复压要求由 limits 给出。

approaches 为不同方向的实际到达连接，现场 divider-checked 给独立隔离。不同许可限定可到达的分道，其他路口当前不可用时不能用几何上相邻的车道宣告可过。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
