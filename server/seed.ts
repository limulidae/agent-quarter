import type { OfficeState } from '../shared/types.js';

export function seedState(): OfficeState {
  return {
    departments: [
      { id: 'chief', name: '幕僚室', floor: 1, color: '#8b6f47', description: '虛擬替身與幕僚長，拆任務、派工、彙報', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'admin', name: '行政部', floor: 1, color: '#7a8b6f', description: '收信、行事曆、文件整理', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'publishing', name: '出版部', floor: 1, color: '#a26769', description: '排版、校對、列印', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'news', name: '新聞部', floor: 2, color: '#4f772d', description: '找新聞、篩選、寫新聞稿', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'engineering', name: '工程部', floor: 2, color: '#31572c', description: '看 issue、修 bug、寫 code', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'review', name: '審查部', floor: 2, color: '#577590', description: 'code review、品質把關', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'research', name: '研究部', floor: 3, color: '#6d597a', description: '技術研究、競品分析', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'support', name: '客服部', floor: 3, color: '#b56576', description: '客服回覆草稿、FAQ', confidentialOnlyInternal: false, allowedAdapters: [] },
      { id: 'finance', name: '財務部', floor: 3, color: '#355070', description: '報表、費用整理（機密只准內部 model）', confidentialOnlyInternal: true, allowedAdapters: [] },
    ],
    models: [
      { id: 'mock', name: 'Mock（示範）', adapter: 'mock', model: '', internal: true },
      { id: 'claude-sonnet', name: 'Claude Sonnet', adapter: 'claude-code', model: 'sonnet', internal: false },
      { id: 'claude-opus', name: 'Claude Opus', adapter: 'claude-code', model: 'opus', internal: false },
      { id: 'cursor-auto', name: 'Cursor', adapter: 'cursor', model: '', internal: false },
      { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', model: '', internal: false },
      { id: 'gemini-flash', name: 'Gemini Flash', adapter: 'gemini', model: 'gemini-2.5-flash', internal: false },
      { id: 'internal-opencode', name: '公司內部 model（OpenCode）', adapter: 'opencode', model: '', internal: true },
      { id: 'internal-openai', name: '公司內部 model（OpenAI 相容）', adapter: 'openai-compatible', model: '', internal: true, endpoint: '', apiKeyEnv: 'INTERNAL_MODEL_API_KEY' },
    ],
    employees: [
      emp('chief-lead', '小替', '幕僚長（虛擬替身）', 'chief', null, true, 'claude-sonnet', '#8b6f47'),
      emp('admin-lead', '阿行', '行政主管', 'admin', 'chief-lead', true, 'gemini-flash', '#7a8b6f'),
      emp('admin-1', '小秘', '行政專員', 'admin', 'admin-lead', false, 'mock', '#a3b18a'),
      emp('pub-lead', '阿版', '出版主管', 'publishing', 'chief-lead', true, 'claude-sonnet', '#a26769'),
      emp('pub-1', '小印', '排版專員', 'publishing', 'pub-lead', false, 'mock', '#c98a8d'),
      emp('news-lead', '阿聞', '新聞主管', 'news', 'chief-lead', true, 'claude-sonnet', '#4f772d'),
      emp('news-1', '小採', '採集員', 'news', 'news-lead', false, 'gemini-flash', '#90a955'),
      emp('news-2', '小篩', '篩選員', 'news', 'news-lead', false, 'mock', '#b5c99a'),
      emp('news-3', '小稿', '撰稿員', 'news', 'news-lead', false, 'claude-sonnet', '#718355'),
      emp('eng-lead', '阿工', '工程主管', 'engineering', 'chief-lead', true, 'claude-opus', '#31572c'),
      emp('eng-1', '小修', '工程師', 'engineering', 'eng-lead', false, 'internal-opencode', '#40916c'),
      emp('eng-2', '小碼', '工程師', 'engineering', 'eng-lead', false, 'cursor-auto', '#74c69d'),
      emp('rev-lead', '阿審', '審查主管', 'review', 'chief-lead', true, 'claude-opus', '#577590'),
      emp('rev-1', '小查', '審查員', 'review', 'rev-lead', false, 'mock', '#8ea8c3'),
      emp('res-lead', '阿研', '研究主管', 'research', 'chief-lead', true, 'antigravity', '#6d597a'),
      emp('res-1', '小探', '研究員', 'research', 'res-lead', false, 'gemini-flash', '#9a8c98'),
      emp('sup-lead', '阿客', '客服主管', 'support', 'chief-lead', true, 'claude-sonnet', '#b56576'),
      emp('sup-1', '小服', '客服專員', 'support', 'sup-lead', false, 'mock', '#d08c9e'),
      emp('fin-lead', '阿財', '財務主管', 'finance', 'chief-lead', true, 'internal-opencode', '#355070'),
      emp('fin-1', '小帳', '財務專員', 'finance', 'fin-lead', false, 'internal-openai', '#5e7a99'),
    ],
    tasks: [],
    routines: [
      routine('r-mail', '收信摘要', '0 9 * * 1-5', 'admin-lead', '整理信箱', '檢查新信，分類並摘要需要我處理的信件，只寫草稿不要寄出。'),
      routine('r-github', 'GitHub issues 巡邏', '0 * * * *', 'eng-lead', '看 GitHub issues', '查看指派給我的 GitHub issues 與 bug system 新單，摘要優先順序並建議下一步。'),
      routine('r-review', 'Code review 巡邏', '30 * * * *', 'rev-lead', '看 code review', '查看新的 PR 與指名我的 review comments，寫 review 草稿，等我批准再留言。', true),
      routine('r-news', '新聞巡邏', '0 8,12,17 * * *', 'news-1', '找新聞', '巡邏新聞來源，挑出值得看的，交給篩選員去重排序。'),
    ],
    approvals: [],
    audit: [],
  };
}

function emp(
  id: string, name: string, title: string, departmentId: string,
  managerId: string | null, isLead: boolean, defaultModelId: string, color: string,
) {
  const all = ['mock', 'claude-sonnet', 'claude-opus', 'cursor-auto', 'antigravity', 'gemini-flash', 'internal-opencode', 'internal-openai'];
  return {
    id, name, title, departmentId, managerId, isLead,
    defaultModelId,
    allowedModelIds: all,
    fallbackModelIds: defaultModelId === 'mock' ? [] : ['mock'],
    workspace: '',
    status: 'idle' as const,
    currentTaskId: null,
    color,
  };
}

function routine(
  id: string, name: string, cron: string, employeeId: string,
  title: string, prompt: string, outward = false,
) {
  return {
    id, name, cron, employeeId, title, prompt, outward,
    confidential: false, enabled: false, lastRunMinute: null, lastRunAt: null,
  };
}
