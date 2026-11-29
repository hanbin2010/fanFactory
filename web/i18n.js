// 软件工厂面板：界面文字的中/日双语字典与取词函数（纯静态，无依赖）
// 字典里的值都是受控常量（可含少量 <b>/<code>/<a> 标签）；参数 {x} 由调用方负责 esc()。
(function (g) {
  'use strict';

  const zh = {
    'meta.htmllang': 'zh-CN',
    'meta.locale': 'zh-CN',
    'app.name': '软件工厂',
    'nav.new': '下单',
    'nav.lessons': '教训',
    'nav.whitelist': '小单白名单',

    'status.NEW': '新单', 'status.TRIAGING': '厂长分诊', 'status.WAITING_USER': '待你处理', 'status.DISPATCHING': '厂长派工',
    'status.WORKING': '工人干活', 'status.VERIFYING': '验收中', 'status.HANDOVER': '交接讨论中', 'status.RECONCILING': '对账中',
    'status.DONE': '已完成', 'status.CANCELLED': '已取消',
    'kind.small': '小单', 'kind.probe': '探针', 'kind.delivery': '交付',
    'ttype.dev': '开发', 'ttype.doc': '文书', 'ttype.research': '调研',
    'wait.sign_contract': '契约待签字', 'wait.question': '厂长提问', 'wait.escalation': '升级：需要你决定', 'wait.final_accept': '待终验',
    'by.scheduler': '调度器', 'by.manager': '厂长', 'by.worker': '工人', 'by.user': '签字人', 'by.cold-verifier': '冷验证',

    'md.none': '（无）',
    'ago.s': '{n} 秒前', 'ago.m': '{n} 分钟前', 'ago.h': '{n} 小时前', 'ago.d': '{n} 天前',

    'count.waiting': '待你处理', 'count.busy': '进行中', 'count.handover': '交接中', 'count.done': '已完成', 'count.cost': '累计花费',
    'group.waiting': '待你处理', 'group.handover': '交接讨论中', 'group.busy': '进行中', 'group.done': '已完成', 'group.cancelled': '已取消',
    'list.empty': '还没有订单。<br><a href="#/new">下第一单 →</a>',
    'meta.probe': '·侦察', 'meta.important': '重要', 'meta.discuss': '讨论优先', 'meta.heartbeat': '心跳 {ago}',

    'new.title': '下单',
    'new.intro': '入口只收原始需求。模糊是合法输入——范围、验收、约束由厂长分诊后起草契约，你签字。',
    'new.req.label': '原始需求', 'new.req.hint': '（必填，原文照录）',
    'new.req.ph': '想让工厂做什么？说不清也没关系。',
    'new.source.label': '来源 / 关联票号', 'new.opt': '（选填）',
    'new.repo.label': '目标仓库', 'new.repo.hint': '（下拉选择；可在下方添加路径）',
    'new.repo.default': '{p}（默认）',
    'new.repo.ph': '新仓库的绝对路径',
    'new.repo.add': '添加', 'new.repo.del': '删除所选',
    'new.repo.nodel': '默认仓库不可删除',
    'toast.repo.added': '已添加仓库：{p}', 'toast.repo.deleted': '已删除仓库：{p}', 'toast.repo.needpath': '请先填写仓库路径',
    'new.pointers.label': '相关文件指针', 'new.pointers.hint': '（选填，路径/链接，不用贴内容）',
    'new.important': '重要订单（验收时加冷验证，多花一次调用）',
    'new.discuss': '先讨论，不要直接起草',
    'new.submit': '提交，交给厂长分诊',
    'toast.ordered': '已下单 {id}，厂长分诊中',

    'ap.title': '{wait} · 等待 {ago}',
    'ap.sign.q': '厂长起草了<b>{kind}契约</b>（{ttype}{cat}）。请读下面的签字页；附件是给厂长和工人的细节，可不读。',
    'ap.sign.cat': ' · 小单类别「{c}」',
    'ap.gate.ok': '✓ 关卡检查通过：签字页六项齐全，附件里验收/范围外不为空',
    'ap.fa.done': '签字时约定的完成标准：',
    'ct.page': '签字页',
    'ct.appendix': '附件：给厂长、工人、验证员的细节（{n} 行，可不读，但同样有约束力）',
    'ap.sign.ph': '打回或回复时写意见；点 Edit 会把草稿放进来供你修改',
    'ap.btn.approve': 'Approve · 签字', 'ap.btn.edit': 'Edit · 改完再签', 'ap.btn.reject': 'Reject · 打回重拟',
    'ap.btn.submitedit': '提交修改并签字',
    'ap.q.category': '分类：', 'ap.q.tried': '试过什么：', 'ap.q.evidence': '证据：',
    'ap.q.ph': '补充说明 / 你的回答',
    'ap.btn.respond': 'Respond · 回答',
    'ap.fa.q': '厂长验收通过{cold}。抽查证据表和交付报告后终验；通过即合并分支 <code>{branch}</code> 到主线。',
    'ap.fa.cold': '，冷验证{r}', 'ap.fa.cold.pass': '通过', 'ap.fa.cold.fail': '不通过',
    'ap.fa.ph': '不通过时写明具体哪条没过（会带着它退回派工，不整单重来）',
    'ap.btn.final.approve': 'Approve · 终验通过并合并', 'ap.btn.final.reject': 'Reject · 不通过，退回',
    'ap.handover': '交接讨论', 'ap.cancel': '取消订单',

    'pv.cmd': '本机验证命令（独立目录、独立分支，不影响你当前的分支和工作区）：',
    'pv.running': '预览运行中', 'pv.open': '打开链接', 'pv.stop': '停止预览',
    'pv.idle': '运行的是未合并、未经人审的代码；{n} 分钟无操作自动回收，通过/退回/取消时自动停止。',
    'pv.declared': '<b>实际效果预览</b>：在本单分支工作区里启动仓库声明的预览命令（仅本机可访问，除非人工改了 previewHost）。',
    'pv.start': '启动预览', 'pv.starting': '启动中…',
    'pv.warn': '运行的是未合并、未经人审的代码。',
    'pv.none.a': '本仓库没有声明预览', 'pv.none.b': '，请用下面的命令在本机验证：',
    'pv.invalid': '（声明无效：{e}）',
    'toast.pv.started': '预览已启动', 'toast.pv.stopped': '预览已停止',

    'ho.title': '交接讨论中',
    'ho.intro': '：调度器已暂停本单，厂长 session 交给你。SSH 到服务器后在终端执行：',
    'ho.after': '和厂长讨论（可以让它改契约草稿）。讨论完回到这里点「收回」，然后在审批卡上签字——签字只在网页完成才算数、才留痕。',
    'ho.reclaim': '收回控制',

    'tc.draft': '草稿（待签字）',
    'tc.signed': '已签字 v{v} · {kind} · {by} · {at}',
    'tc.none': '厂长还没起草契约。',
    'rp.last': '最近一次验收 · {at}',
    'rp.pass': '厂长判通过', 'rp.fail': '未通过', 'rp.running': '进行中',
    'rp.checks': '确定性检查', 'rp.failed': '未通过项', 'rp.evidence': '厂长证据表', 'rp.cold': '冷验证证据表',
    'rp.attempt': '第 {n} 次尝试 · {p} · {o}',
    'rp.deadline': '截止 {at}',
    'rp.ins': '派工指令 {f}（sha256 {h}）',
    'rp.worker': '工人报告',
    'rp.nodispatch': '还没有派工。',
    'rc.title': '验收对账',
    'rc.lessons': '本单产出的候选教训',

    'dt.thinking': '厂长思考中…',
    'dt.working': '工人干活中 · 心跳 {ago}',
    'tab.contract': '契约', 'tab.timeline': '时间线', 'tab.reports': '交付报告', 'tab.reconcile': '对账与教训',
    'dt.phase': '（侦察阶段）',
    'dt.attempts': '尝试 {a}/{m}',
    'dt.cost': '花费 ${c} / 预算 ${b}',
    'dt.cancel': '取消',
    'dt.source': '来源：{s}', 'dt.pointers': '指针：{p}', 'dt.repo': '仓库：{r}',
    'cf.cancel': '确定取消这个订单？进行中的工人会被终止。',
    'toast.needcomment': '请先写明意见',
    'toast.act.approve': '已签字', 'toast.act.edit': '已修改并签字', 'toast.act.reject': '已打回', 'toast.act.respond': '已回答，厂长继续',
    'toast.act.cancel': '已取消', 'toast.act.handover': '已交接', 'toast.act.reclaim': '已收回', 'toast.act.default': '完成',

    'ls.status.candidate': '候选', 'ls.status.approved': '已签字', 'ls.status.rejected': '已驳回/退役',
    'ls.kind.default': '默认验收项', 'ls.kind.rule': '规则',
    'ls.aud.worker': '工人工位', 'ls.aud.manager': '厂长工位',
    'ls.evidence': '证据', 'ls.review': '复核 {d}',
    'ls.when': '当', 'ls.then': '则',
    'ls.approve': '签字生效', 'ls.edit': '修改后签字', 'ls.reject': '驳回', 'ls.retire': '退役',
    'ls.title': '学习回路',
    'ls.intro': '厂长只能提议，签字才进规则库；按任务类型和工位按需附进契约与派工。',
    'ls.distill': '定期提炼（合并重复、查反例）', 'ls.distilling': '提炼中…',
    'ls.cand': '候选池', 'ls.rules': '规则库', 'ls.empty': '空',
    'toast.distill': '已开始提炼，完成后通知',
    'pr.edit': '修改规则内容：', 'pr.reason': '原因（可空）：',
    'toast.updated': '已更新',

    'wl.del': '删',
    'wl.intro': '只有白名单内的类别能走小单快速通道（模板 C，一键签字）。类别的预设工具档位由调度器强制，厂长不得扩大。保存即签字。',
    'wl.signed': '当前版本签字：',
    'wl.th.category': '类别', 'wl.th.description': '说明', 'wl.th.task_type': '任务类型', 'wl.th.profile': '工具档位',
    'wl.add': '+ 加一行', 'wl.save': '保存并签字',
    'toast.wl.saved': '白名单已保存并签字',

    'rt.idle.title': '工厂待命中',
    'rt.idle.body': '没有需要你处理的订单。',
    'toast.connfail': '连接调度器失败：{e}',
  };

  const ja = {
    'meta.htmllang': 'ja',
    'meta.locale': 'ja-JP',
    'app.name': 'ソフトウェアファクトリー',
    'nav.new': '発注',
    'nav.lessons': '教訓',
    'nav.whitelist': '小口案件ホワイトリスト',

    'status.NEW': '新規', 'status.TRIAGING': '工場長が仕分け中', 'status.WAITING_USER': '要対応', 'status.DISPATCHING': '工場長が作業割当中',
    'status.WORKING': '作業員が作業中', 'status.VERIFYING': '検収中', 'status.HANDOVER': '引き継ぎ協議中', 'status.RECONCILING': '突合中',
    'status.DONE': '完了', 'status.CANCELLED': 'キャンセル済み',
    'kind.small': '小口案件', 'kind.probe': 'プローブ', 'kind.delivery': '納品',
    'ttype.dev': '開発', 'ttype.doc': '文書', 'ttype.research': '調査',
    'wait.sign_contract': '契約の署名待ち', 'wait.question': '工場長からの質問', 'wait.escalation': 'エスカレーション：判断が必要です', 'wait.final_accept': '最終検収待ち',
    'by.scheduler': 'スケジューラ', 'by.manager': '工場長', 'by.worker': '作業員', 'by.user': '署名者', 'by.cold-verifier': 'コールド検証',

    'md.none': '（なし）',
    'ago.s': '{n}秒前', 'ago.m': '{n}分前', 'ago.h': '{n}時間前', 'ago.d': '{n}日前',

    'count.waiting': '要対応', 'count.busy': '進行中', 'count.handover': '引き継ぎ中', 'count.done': '完了', 'count.cost': '累計費用',
    'group.waiting': '要対応', 'group.handover': '引き継ぎ協議中', 'group.busy': '進行中', 'group.done': '完了', 'group.cancelled': 'キャンセル済み',
    'list.empty': '注文はまだありません。<br><a href="#/new">最初の注文を出す →</a>',
    'meta.probe': '·偵察', 'meta.important': '重要', 'meta.discuss': '協議優先', 'meta.heartbeat': 'ハートビート {ago}',

    'new.title': '発注',
    'new.intro': '入口では元の要望だけを受け付けます。曖昧でも構いません——範囲・検収条件・制約は工場長が仕分けしたうえで契約を起草し、あなたが署名します。',
    'new.req.label': '元の要望', 'new.req.hint': '（必須・原文のまま）',
    'new.req.ph': '工場に何をしてほしいですか？うまく説明できなくても大丈夫です。',
    'new.source.label': '出所 / 関連チケット番号', 'new.opt': '（任意）',
    'new.repo.label': '対象リポジトリ', 'new.repo.hint': '（プルダウンで選択。下でパスを追加できます）',
    'new.repo.default': '{p}（既定）',
    'new.repo.ph': '新しいリポジトリの絶対パス',
    'new.repo.add': '追加', 'new.repo.del': '選択を削除',
    'new.repo.nodel': '既定のリポジトリは削除できません',
    'toast.repo.added': 'リポジトリを追加しました：{p}', 'toast.repo.deleted': 'リポジトリを削除しました：{p}', 'toast.repo.needpath': '先にリポジトリのパスを入力してください',
    'new.pointers.label': '関連ファイルのポインタ', 'new.pointers.hint': '（任意・パス/リンク。内容の貼り付けは不要）',
    'new.important': '重要注文（検収時にコールド検証を追加。呼び出しが1回増えます）',
    'new.discuss': 'まず協議する（いきなり起草しない）',
    'new.submit': '送信して工場長の仕分けへ',
    'toast.ordered': '{id} を発注しました。工場長が仕分け中です',

    'ap.title': '{wait} · 待機開始 {ago}',
    'ap.sign.q': '工場長が<b>{kind}契約</b>を起草しました（{ttype}{cat}）。下の署名ページをお読みください。添付は工場長・作業者向けの詳細で、読まなくても構いません。',
    'ap.sign.cat': ' · 小口案件カテゴリ「{c}」',
    'ap.gate.ok': '✓ ゲートチェック合格：署名ページの6項目がそろい、添付の検収条件・範囲外も空ではありません',
    'ap.fa.done': '署名時に合意した完了基準：',
    'ct.page': '署名ページ',
    'ct.appendix': '添付：工場長・作業者・検証者向けの詳細（{n} 行。読まなくても構いませんが、同じく拘束力があります）',
    'ap.sign.ph': '差し戻し・返信時に意見を書いてください。Edit を押すと草稿が入り、修正できます',
    'ap.btn.approve': 'Approve · 署名', 'ap.btn.edit': 'Edit · 修正して署名', 'ap.btn.reject': 'Reject · 差し戻して再起草',
    'ap.btn.submitedit': '修正を提出して署名',
    'ap.q.category': '分類：', 'ap.q.tried': '試したこと：', 'ap.q.evidence': '証拠：',
    'ap.q.ph': '補足説明 / あなたの回答',
    'ap.btn.respond': 'Respond · 回答',
    'ap.fa.q': '工場長の検収に合格しました{cold}。証拠表と納品レポートを抜き取り確認のうえ最終検収してください。承認するとブランチ <code>{branch}</code> がメインラインにマージされます。',
    'ap.fa.cold': '（コールド検証：{r}）', 'ap.fa.cold.pass': '合格', 'ap.fa.cold.fail': '不合格',
    'ap.fa.ph': '不合格の場合は、どの項目が通らなかったかを具体的に書いてください（その内容を添えて作業割当に差し戻します。注文全体のやり直しにはなりません）',
    'ap.btn.final.approve': 'Approve · 最終検収合格・マージ', 'ap.btn.final.reject': 'Reject · 不合格・差し戻し',
    'ap.handover': '引き継ぎ協議', 'ap.cancel': '注文をキャンセル',

    'pv.cmd': 'ローカル検証コマンド（独立したディレクトリ・ブランチで実行され、現在のブランチや作業ツリーには影響しません）：',
    'pv.running': 'プレビュー実行中', 'pv.open': 'リンクを開く', 'pv.stop': 'プレビューを停止',
    'pv.idle': '実行されているのは、マージ前で人のレビューを受けていないコードです。{n} 分間操作がないと自動で回収され、承認/差し戻し/キャンセル時にも自動停止します。',
    'pv.declared': '<b>実際の動作プレビュー</b>：この注文のブランチの作業ツリーで、リポジトリが宣言したプレビューコマンドを起動します（ローカルからのみアクセス可能。手動で previewHost を変更した場合を除く）。',
    'pv.start': 'プレビューを起動', 'pv.starting': '起動中…',
    'pv.warn': '実行されるのは、マージ前で人のレビューを受けていないコードです。',
    'pv.none.a': 'このリポジトリにはプレビューが宣言されていません', 'pv.none.b': '。下のコマンドでローカル検証してください：',
    'pv.invalid': '（宣言が無効：{e}）',
    'toast.pv.started': 'プレビューを起動しました', 'toast.pv.stopped': 'プレビューを停止しました',

    'ho.title': '引き継ぎ協議中',
    'ho.intro': '：スケジューラはこの注文を一時停止し、工場長のセッションをあなたに引き渡しました。サーバーに SSH 接続し、ターミナルで次を実行してください：',
    'ho.after': '工場長と協議します（契約草稿の修正を依頼することもできます）。協議が終わったらここに戻って「制御を戻す」を押し、承認カードで署名してください——署名はウェブ上で行ったものだけが有効で、記録に残ります。',
    'ho.reclaim': '制御を戻す',

    'tc.draft': '草稿（署名待ち）',
    'tc.signed': '署名済み v{v} · {kind} · {by} · {at}',
    'tc.none': '工場長はまだ契約を起草していません。',
    'rp.last': '直近の検収 · {at}',
    'rp.pass': '工場長が合格と判定', 'rp.fail': '不合格', 'rp.running': '進行中',
    'rp.checks': '決定的チェック', 'rp.failed': '不合格項目', 'rp.evidence': '工場長の証拠表', 'rp.cold': 'コールド検証の証拠表',
    'rp.attempt': '第 {n} 回の試行 · {p} · {o}',
    'rp.deadline': '期限 {at}',
    'rp.ins': '作業指示 {f}（sha256 {h}）',
    'rp.worker': '作業員レポート',
    'rp.nodispatch': 'まだ作業割当はありません。',
    'rc.title': '検収の突合',
    'rc.lessons': 'この注文で出た教訓候補',

    'dt.thinking': '工場長が思考中…',
    'dt.working': '作業員が作業中 · ハートビート {ago}',
    'tab.contract': '契約', 'tab.timeline': 'タイムライン', 'tab.reports': '納品レポート', 'tab.reconcile': '突合と教訓',
    'dt.phase': '（偵察フェーズ）',
    'dt.attempts': '試行 {a}/{m}',
    'dt.cost': '費用 ${c} / 予算 ${b}',
    'dt.cancel': 'キャンセル',
    'dt.source': '出所：{s}', 'dt.pointers': 'ポインタ：{p}', 'dt.repo': 'リポジトリ：{r}',
    'cf.cancel': 'この注文をキャンセルしますか？作業中の作業員は終了させられます。',
    'toast.needcomment': '先に意見を書いてください',
    'toast.act.approve': '署名しました', 'toast.act.edit': '修正して署名しました', 'toast.act.reject': '差し戻しました', 'toast.act.respond': '回答しました。工場長が続行します',
    'toast.act.cancel': 'キャンセルしました', 'toast.act.handover': '引き継ぎました', 'toast.act.reclaim': '制御を戻しました', 'toast.act.default': '完了しました',

    'ls.status.candidate': '候補', 'ls.status.approved': '署名済み', 'ls.status.rejected': '却下/廃止',
    'ls.kind.default': '既定の検収項目', 'ls.kind.rule': 'ルール',
    'ls.aud.worker': '作業員向け', 'ls.aud.manager': '工場長向け',
    'ls.evidence': '根拠', 'ls.review': '見直し {d}',
    'ls.when': 'もし', 'ls.then': 'ならば',
    'ls.approve': '署名して有効化', 'ls.edit': '修正して署名', 'ls.reject': '却下', 'ls.retire': '廃止',
    'ls.title': '学習ループ',
    'ls.intro': '工場長は提案のみ可能で、署名して初めてルールライブラリに入ります。タスク種別と対象に応じて、必要なときに契約と作業指示へ添付されます。',
    'ls.distill': '定期精製（重複の統合・反例の確認）', 'ls.distilling': '精製中…',
    'ls.cand': '候補プール', 'ls.rules': 'ルールライブラリ', 'ls.empty': 'なし',
    'toast.distill': '精製を開始しました。完了したら通知します',
    'pr.edit': 'ルールの内容を修正：', 'pr.reason': '理由（空でも可）：',
    'toast.updated': '更新しました',

    'wl.del': '削除',
    'wl.intro': 'ホワイトリストにあるカテゴリだけが小口案件の高速レーン（テンプレート C・ワンクリック署名）を使えます。カテゴリごとの既定ツール権限はスケジューラが強制し、工場長は拡大できません。保存すると署名したことになります。',
    'wl.signed': '現行バージョンの署名：',
    'wl.th.category': 'カテゴリ', 'wl.th.description': '説明', 'wl.th.task_type': 'タスク種別', 'wl.th.profile': 'ツール権限',
    'wl.add': '+ 行を追加', 'wl.save': '保存して署名',
    'toast.wl.saved': 'ホワイトリストを保存して署名しました',

    'rt.idle.title': '工場は待機中です',
    'rt.idle.body': '対応が必要な注文はありません。',
    'toast.connfail': 'スケジューラへの接続に失敗しました：{e}',
  };

  const DICT = { zh, ja };
  const KEY = 'factory.lang';
  let lang = 'zh';
  try {
    const s = localStorage.getItem(KEY);
    if (s === 'zh' || s === 'ja') lang = s;
  } catch { /* localStorage 不可用：保持默认中文 */ }

  const has = (key) => Object.prototype.hasOwnProperty.call(DICT[lang], key);
  function t(key, p) {
    const s = has(key) ? DICT[lang][key] : Object.prototype.hasOwnProperty.call(zh, key) ? zh[key] : key;
    return p ? s.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(p, k) ? String(p[k]) : m)) : s;
  }
  function setLang(l) {
    if (l !== 'zh' && l !== 'ja') return;
    lang = l;
    try { localStorage.setItem(KEY, l); } catch { /* 忽略 */ }
  }

  g.I18N = { dict: DICT, t, has, setLang, lang: () => lang };
})(globalThis);
