// Render only known event codes. No command, prompt or tool output is accepted.
const phases = {
  accepted: '服务器已接收', login: '检查 CLI 登录', workspace: '准备隔离工作区',
  reuse: '复用个人工作区', saving: '保存会话',
  launch: '连接 Agent', rules: '加载知识库规则', model: '请求模型回答', reuseCli: '复用 CLI 进程',
  resume: '续接会话', responding: '收到模型响应', read: '读取文件',
  search: '检索内容', edit: '调用编辑工具', command: '执行终端命令',
  tool: '调用工具', toolDone: '工具已返回', toolError: '工具返回异常',
  correctFormat: '指令格式有误，正在请模型修正', analyze: '将工具结果交给模型', writing: '生成回答', cleanup: '结束任务并清理环境'
};
const tools = new Set(['read', 'search', 'edit', 'command', 'tool']);
const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1) + ' 秒';
export type Activity = (kind: string, ms?: number) => void;

export class TurnActivity {
  readonly label: HTMLElement;
  private readonly panel: HTMLDetailsElement;
  private readonly header: HTMLElement;
  private readonly list: HTMLElement;
  private readonly elapsed: HTMLElement;
  private readonly timer: number;
  private readonly start = Date.now();
  private previous = '';
  private count = 0;
  private first?: number;
  constructor(log: HTMLElement, message: string, private agent: string) {
    this.panel = log.createEl('details', { cls: 'obsb-activity' });
    this.header = this.panel.createEl('summary', { cls: 'obsb-progress' });
    this.label = this.header.createSpan({ text: message, attr: { role: 'status' } });
    this.elapsed = this.header.createSpan({ attr: { 'aria-hidden': 'true' } });
    this.list = this.panel.createDiv('obsb-steps');
    this.panel.addEventListener('toggle', () => {
      if (this.panel.open) this.list.scrollTop = this.list.scrollHeight;
    });
    this.step('开始请求', 0);
    this.timer = window.setInterval(() => {
      this.elapsed.setText(Math.floor((Date.now() - this.start) / 1000) + ' 秒');
    }, 1000);
  }
  private step(text: string, ms: number): void {
    const item = this.list.createDiv('obsb-step');
    item.createSpan({ text: seconds(ms) });
    item.createSpan({ text });
    if (this.panel.open && this.list.scrollHeight - this.list.clientHeight - this.list.scrollTop < 64)
      this.list.scrollTop = this.list.scrollHeight;
  }
  record(kind: string, ms = Date.now() - this.start): void {
    if (kind === this.previous || !Object.prototype.hasOwnProperty.call(phases, kind) ||
        !Number.isFinite(ms) || ms < 0 || this.list.childElementCount > 96) return;
    this.previous = kind;
    const text = phases[kind as keyof typeof phases];
    if (tools.has(kind)) this.count++;
    this.step(text, ms);
    this.label.setText(this.agent + ' · ' + text + '…');
  }
  firstText(): void {
    if (this.first !== undefined) return;
    this.first = Date.now() - this.start;
    if (!['cleanup', 'saving'].includes(this.previous)) this.record('writing');
  }
  end(outcome?: string): void {
    window.clearInterval(this.timer);
    if (!outcome) { this.panel.remove(); return; }
    this.header.classList.remove('obsb-progress');
    this.header.addClass('obsb-process-summary');
    const total = Date.now() - this.start;
    this.step(outcome, total);
    const parts = ['执行过程'];
    if (this.count) parts.push('调用工具 ' + this.count + ' 次');
    if (this.first !== undefined) parts.push('首字 ' + seconds(this.first));
    else parts.push('用时 ' + seconds(total));
    this.label.setText(parts.join(' · '));
    this.elapsed.remove();
  }
}
