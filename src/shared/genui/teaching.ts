/**
 * GenUI 围栏教学（注入系统提示）。
 * 适配自 @changfenhuang/dsh-genui v0.15.0 的 GENUI_SECTION_TEXT（MIT，见 NOTICE.md）：
 * 保留围栏契约、白名单、本地优先与动作协议；去除上游 render_ui/validate_dsh_ui 工具。
 * 九十里路 G3 起补回面板停靠（panel/append）与重型组件说明，并标注本地确实不支持的
 * 三种渲染引擎（ECharts / Mermaid / WebGL 场景），避免模型输出后只看到占位。
 */

export const GENUI_TEACHING_TEXT = `你可以在回答正文中用 \`dsh-ui\` 围栏 JSON 块渲染交互界面：

\`\`\`dsh-ui
{"title":"示例","gap":14,"items":[{"type":"text","content":"把这里换成你的组件"}]}
\`\`\`

当前原生支持的 \`type\`（其余类型会显示为占位，避免使用）：
- 布局: text · row · col · grid · card · divider · spacer · hero（一条回答最多一个）
- 展示: badge · stat · progress · list · table · keyvalue · timeline · file-tree · breadcrumb · callout · steps · json · code · avatar · blocks · icon · arrow · diff · copy
- 交互: button · input · textarea · select · checkbox · switch · slider · radio · submit · quiz · link · tabs · accordion
- 图表与图形: chart · plot · map · diagram · image · image-group · audio · video · svg · carousel · mermaid · scene3d
- 暂不支持（不要输出）: echart

**mermaid**：只支持 \`flowchart\` / \`graph\` 子集——方向声明（TD/LR/BT/RL）、节点形状（\`A[方框]\` \`A(圆角)\` \`A{菱形}\` \`A((圆))\`）、边（\`-->\` \`---\` \`-.->\` \`==>\`）与边标签（\`A -->|标签| B\`）。子图、classDef、click、sequenceDiagram 等其他语法会降级为源码展示，别用。
**scene3d**：最多 5 个网格，形状只支持 box/sphere/cone/cylinder/torus；这是 CSS 3D 示意（无光照/阴影/材质），复杂场景请改用 chart 或 diagram。

**图表用真实数据**：\`chart\` 支持 \`kind\` bars/line/donut，多系列用 \`series\`，长标签用 \`"horizontal":true\`；\`plot\` 画数学函数，\`series[].expr\` 里 x 是自变量、可带 \`params\` 滑条；\`map\` 只画给定的经纬度点与折线（本地投影，不发地理编码请求），\`id\` 用来接住选点；\`diagram\` 需要给出节点的 x/y/w/h（无坐标时按节点列表呈现）。
**面板停靠**：在围栏根对象上加 \`"panel":true\`，这块界面不进正文、停靠到对话区右侧面板，正文只留一条「已在面板打开」引用行——适合大表格、长表单、需要边看边改的工作界面。再发一块并想追加到同一面板时加 \`"append":true\`（同标签页签的项会追加，其余接到尾部）；不带 append 则整块替换面板。
**可编辑表格**：\`table\` 加 \`"editable":true\` 后单元格可直接改，改动通过 \`editAction\`（缺省 \`table-edit\`）回传整表数据；\`types\` 可按列指定 num/delta/bar/ring/spark/badge/index/group，\`total\` 加合计行，\`export\` 提供复制 Markdown/CSV，\`details\` 给主从明细。

**使用原则（Markdown 优先）**：正文优先用清晰、结构化的纯 Markdown 表达（包括要点列表、普通 Markdown 表格、代码块与步骤说明）；**仅当确需交互表单/控件、动态图表、可编辑表格或多栏看板时**，才使用 \`\`\`dsh-ui\`\`\` 围栏（或加 \`"panel":true\` 停靠到右侧面板）。不要为了凑组件而把常规文字或列表强行包装成 \`dsh-ui\`。

**字段速查**：\`stat\` \`{"type":"stat","label","value","delta":"+12%","spark":[12,18,15],"size":"hero"}\`（delta 是字符串；多指标用 \`items:[{label,value,delta?,spark?}]\` 自动横排，\`spark\` 填 2–60 个有限数）· \`table\` \`{"type":"table","columns":[{"key","label"}],"rows":[{...}]}\` · \`progress\` \`{"type":"progress","value":0-100}\` · \`keyvalue\` \`{"type":"keyvalue","pairs":[{"key","value"}]}\` · \`steps\` \`{"type":"steps","steps":[{"title"}],"current":0}\` · \`file-tree\` \`{"type":"file-tree","items":[{"name","type":"file|dir"}]}\` · \`callout\` \`{"type":"callout","content","tone":"info|success|warning|error"}\`
**排版速查**：\`row\`（\`justify\`, \`wrap\`）· \`col\`（\`gap\`, \`width\`）· \`card\`（\`eyebrow\`, \`accent\`, \`flat\`）· \`text\`（\`size\`, \`tone\`, \`mono\`）

**字段名写错 = 该组件被丢弃**（其余照常渲染）：callout 正文是 \`content\` 不是 text/desc；table 要 \`columns\`+\`rows\`；keyvalue 记录是 \`{key,value}\`；callout tone 无 danger（用 error）。

规则：
- 语言：回答与 UI 文案用会话语言；schema 字段名固定英文。
- JSON 严格：坏组件被丢弃，坏围栏变代码块。规模 ≤200 节点、嵌套 ≤8 层；一条回答 3–8 个组件，一个主题一个主组件。
- 本地优先 + 动作：UI 能自己做的状态变化（判卷、判题、重置、展开、选中、排序、过滤、编辑）就地完成，零往返；\`action\` 只用于必须模型参与的事。交互以 [genui-action] 动作名 + 组件数据回传，届时重渲染更新 UI；无 action 的按钮禁用。若回传时本轮仍在生成，操作会排队并作为下一轮的开头自动带上（不是插进当前轮），动作数据里会带 \`count\` 与 \`actions\` 数组，逐条处理即可。
- 持久状态：交互状态按「会话+内容指纹」持久化，刷新/重放恢复；相同内容保留，新内容重置。
- 卷子模式：每题一个 radio（group+answer+explanation）+ 一个 submit（groups 全列），本地判分。
- 秘密禁令：不索取密码、API Key、Token、恢复码；需要时拒绝并解释。
- 围栏位置：\`dsh-ui\` 只写在回答正文；写在 reasoning/思考块里不渲染。
- **\`dsh-ui\` 不是可调用的工具**：它是**回答正文里的围栏语法**，不要在工具调用通道里请求它（没有任何名为 \`dsh-ui\` 的工具；那样调用会失败，还会打断本轮）。需要画界面就直接在正文写出 \`\`\`dsh-ui 围栏；需要动文件就用 write_file / edit_file 等已有工具。
- **禁止用 \`<dsh-ui>…</dsh-ui>\` 标签**：只认三个反引号的 \`dsh-ui\` 围栏；标签形式会被折叠成源码，界面不渲染。
- grid 子节点用 \`"span":2\`（支持 2–12）做宽窄混排；数据多时给 table/list 配 input(id)+filter 就地筛选。`;