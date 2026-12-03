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

## 回填交接与车道开放办理窗口

    node tools/backfill-office.mjs http://127.0.0.1:终端端口 [本机端口]

办理窗口经本地来件协议新建回填工程（POST /receipt 申报来件，GET /observations 拉取全部资料流建账），接合成沉降仪与载荷计读数，由接收岗分车道办理接收、申请复压、签发、撤限与重新开放。本窗口只办理与记录，不控制实际交通设施；现场隔离与开放以道路岗位事实（traffic、dividers 流）为准。

规则口径：

- 旧测头（unit=old）只在路锥基准上读位移；references 的 moved 登记生效后，受影响车道上该基准的旧读数不再作为稳定依据（挪动后高差再小也不说明稳定），已开放车道记 staled 回到限制。新仪（unit=new）上报固定基准与载荷区段，不受路锥挪动影响。
- 低荷载试车通过只验证本区段本载荷等级；高等级凭据可覆盖低荷载来车，但重车不得借改版标签使用从未测过的等级（未知载荷等级直接拒收）。
- 合成位移上限超过 limits 即需复压；申请复压后凭新仪复压曲线复检（第二次排检），合格才结案。
- 撤栏请求（remove-request）未获接收方确认前，不能当作现场已开放。
- 进入/绕行判定要求：来车方向确有接入连线（approaches）、仍在施工的邻道已隔开（divider-checked）、区段已撤限、凭据载荷覆盖来车且当前稳定依据有效。
- 后补的基准变更只影响其 affected 车道：未经见证交接的区段保持限制，已实办交接的区段依据保留。

接口（均为 JSON）：

- POST /projects {id} 新建回填工程（拉流建账后来件申报，收讫才立项）
- GET /projects/:id/status 回查办理状态与全部事件（签发、撤限、再次开放等）
- GET /projects/:id/dispatch 调度视图：可通行车队与进入区、需第二次排检的区段
- GET /projects/:id/credentials/:cid 凭据核查：当时测点、加载范围、当前是否仍允许下一次进入
- GET /projects/:id/entry?from=&lane=&load= 进入/绕行判定
- POST /projects/:id/instruments {readings:[...]} 两种仪表分别更新（复压曲线由此进入）
- POST /projects/:id/references {references:[...]} 后补基准变更登记（返回影响报告）
- POST /projects/:id/dividers {dividers:[...]} 隔离状态更新
- POST /projects/:id/receive {lane, load, by} 分车道接收
- POST /projects/:id/recompaction {lane, load} 申请复压
- POST /projects/:id/issue {lanes, load} 签发开放凭据
- POST /projects/:id/lift {lane} 撤限
- POST /projects/:id/reopen {lane, load} 重新开放
- POST /projects/:id/barrier-confirm {requestId, by} 接收方确认撤栏
