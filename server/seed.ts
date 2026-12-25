import type { OfficeState } from '../shared/types.js';

export type SeedLocale = 'en' | 'zh-TW';

/**
 * Seed company for new installs. Locale comes from AQ_LOCALE (default 'en'
 * for a global audience; set AQ_LOCALE=zh-TW for the Traditional Chinese
 * seed). Existing data/state.json is never rewritten by locale changes.
 */
export function seedState(locale: SeedLocale = 'en'): OfficeState {
  const en = locale === 'en';
  const L = (english: string, zh: string) => (en ? english : zh);
  return {
    companyName: L('My Company', '我的公司'),
    departments: [
      {
        id: 'chief',
        name: L('Chief of Staff Office', '幕僚室'),
        floor: 1,
        color: '#8b6f47',
        description: L(
          'Your virtual stand-in: breaks down work, dispatches, reports back',
          '虛擬替身與幕僚長，拆任務、派工、彙報',
        ),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'admin',
        name: L('Administration', '行政部'),
        floor: 1,
        color: '#7a8b6f',
        description: L('Email, calendar, documents', '收信、行事曆、文件整理'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'publishing',
        name: L('Publishing', '出版部'),
        floor: 1,
        color: '#a26769',
        description: L('Layout, proofreading, printing', '排版、校對、列印'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'news',
        name: L('News', '新聞部'),
        floor: 2,
        color: '#4f772d',
        description: L('Finds news, filters it, writes drafts', '找新聞、篩選、寫新聞稿'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'engineering',
        name: L('Engineering', '工程部'),
        floor: 2,
        color: '#31572c',
        description: L('Issues, bug fixes, code', '看 issue、修 bug、寫 code'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'review',
        name: L('Review', '審查部'),
        floor: 2,
        color: '#577590',
        description: L('Code review and quality gates', 'code review、品質把關'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'research',
        name: L('Research', '研究部'),
        floor: 3,
        color: '#6d597a',
        description: L('Technical research and competitive analysis', '技術研究、競品分析'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'support',
        name: L('Support', '客服部'),
        floor: 3,
        color: '#b56576',
        description: L('Support reply drafts and FAQ', '客服回覆草稿、FAQ'),
        confidentialOnlyInternal: false,
        allowedAdapters: [],
      },
      {
        id: 'finance',
        name: L('Finance', '財務部'),
        floor: 3,
        color: '#355070',
        description: L(
          'Reports and expenses (confidential: internal models only)',
          '報表、費用整理（機密只准內部 model）',
        ),
        confidentialOnlyInternal: true,
        allowedAdapters: [],
      },
    ],
    models: [
      { id: 'mock', name: L('Mock (demo)', 'Mock（示範）'), adapter: 'mock', model: '', internal: true },
      {
        id: 'claude-sonnet',
        name: 'Claude Sonnet',
        adapter: 'claude-code',
        model: 'sonnet',
        internal: false,
      },
      { id: 'claude-opus', name: 'Claude Opus', adapter: 'claude-code', model: 'opus', internal: false },
      { id: 'cursor-auto', name: 'Cursor', adapter: 'cursor', model: '', internal: false },
      { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', model: '', internal: false },
      {
        id: 'gemini-flash',
        name: 'Gemini Flash',
        adapter: 'gemini',
        model: 'gemini-2.5-flash',
        internal: false,
      },
      {
        id: 'internal-opencode',
        name: L('Internal model (OpenCode)', '公司內部 model（OpenCode）'),
        adapter: 'opencode',
        model: '',
        internal: true,
      },
      {
        id: 'internal-openai',
        name: L('Internal model (OpenAI-compatible)', '公司內部 model（OpenAI 相容）'),
        adapter: 'openai-compatible',
        model: '',
        internal: true,
        endpoint: '',
        apiKeyEnv: 'INTERNAL_MODEL_API_KEY',
      },
    ],
    employees: [
      emp(
        'chief-lead',
        L('Echo', '小替'),
        L('Chief of Staff (virtual stand-in)', '幕僚長（虛擬替身）'),
        'chief',
        null,
        true,
        'claude-sonnet',
        '#8b6f47',
      ),
      emp(
        'admin-lead',
        L('Ada', '阿行'),
        L('Administration Lead', '行政主管'),
        'admin',
        'chief-lead',
        true,
        'gemini-flash',
        '#7a8b6f',
      ),
      emp(
        'admin-1',
        L('Mia', '小秘'),
        L('Admin Specialist', '行政專員'),
        'admin',
        'admin-lead',
        false,
        'mock',
        '#a3b18a',
      ),
      emp(
        'pub-lead',
        L('Paul', '阿版'),
        L('Publishing Lead', '出版主管'),
        'publishing',
        'chief-lead',
        true,
        'claude-sonnet',
        '#a26769',
      ),
      emp(
        'pub-1',
        L('Ivy', '小印'),
        L('Layout Specialist', '排版專員'),
        'publishing',
        'pub-lead',
        false,
        'mock',
        '#c98a8d',
      ),
      emp(
        'news-lead',
        L('Nora', '阿聞'),
        L('News Lead', '新聞主管'),
        'news',
        'chief-lead',
        true,
        'claude-sonnet',
        '#4f772d',
      ),
      emp(
        'news-1',
        L('Cole', '小採'),
        L('Collector', '採集員'),
        'news',
        'news-lead',
        false,
        'gemini-flash',
        '#90a955',
      ),
      emp('news-2', L('Faye', '小篩'), L('Filter', '篩選員'), 'news', 'news-lead', false, 'mock', '#b5c99a'),
      emp(
        'news-3',
        L('Wren', '小稿'),
        L('Writer', '撰稿員'),
        'news',
        'news-lead',
        false,
        'claude-sonnet',
        '#718355',
      ),
      emp(
        'eng-lead',
        L('Evan', '阿工'),
        L('Engineering Lead', '工程主管'),
        'engineering',
        'chief-lead',
        true,
        'claude-opus',
        '#31572c',
      ),
      emp(
        'eng-1',
        L('Finn', '小修'),
        L('Engineer', '工程師'),
        'engineering',
        'eng-lead',
        false,
        'internal-opencode',
        '#40916c',
      ),
      emp(
        'eng-2',
        L('Cody', '小碼'),
        L('Engineer', '工程師'),
        'engineering',
        'eng-lead',
        false,
        'cursor-auto',
        '#74c69d',
      ),
      emp(
        'rev-lead',
        L('Rhea', '阿審'),
        L('Review Lead', '審查主管'),
        'review',
        'chief-lead',
        true,
        'claude-opus',
        '#577590',
      ),
      emp(
        'rev-1',
        L('Chad', '小查'),
        L('Reviewer', '審查員'),
        'review',
        'rev-lead',
        false,
        'mock',
        '#8ea8c3',
      ),
      emp(
        'res-lead',
        L('Ruth', '阿研'),
        L('Research Lead', '研究主管'),
        'research',
        'chief-lead',
        true,
        'antigravity',
        '#6d597a',
      ),
      emp(
        'res-1',
        L('Theo', '小探'),
        L('Researcher', '研究員'),
        'research',
        'res-lead',
        false,
        'gemini-flash',
        '#9a8c98',
      ),
      emp(
        'sup-lead',
        L('Cara', '阿客'),
        L('Support Lead', '客服主管'),
        'support',
        'chief-lead',
        true,
        'claude-sonnet',
        '#b56576',
      ),
      emp(
        'sup-1',
        L('Sue', '小服'),
        L('Support Specialist', '客服專員'),
        'support',
        'sup-lead',
        false,
        'mock',
        '#d08c9e',
      ),
      emp(
        'fin-lead',
        L('Fred', '阿財'),
        L('Finance Lead', '財務主管'),
        'finance',
        'chief-lead',
        true,
        'internal-opencode',
        '#355070',
      ),
      emp(
        'fin-1',
        L('Lena', '小帳'),
        L('Finance Specialist', '財務專員'),
        'finance',
        'fin-lead',
        false,
        'internal-openai',
        '#5e7a99',
      ),
    ],
    tasks: [],
    routines: [
      routine(
        'r-mail',
        L('Email digest', '收信摘要'),
        '0 9 * * 1-5',
        'admin-lead',
        L('Triage inbox', '整理信箱'),
        L(
          'Check new mail, classify and summarize what needs my attention. Draft only, do not send.',
          '檢查新信，分類並摘要需要我處理的信件，只寫草稿不要寄出。',
        ),
      ),
      routine(
        'r-github',
        L('GitHub issues patrol', 'GitHub issues 巡邏'),
        '0 * * * *',
        'eng-lead',
        L('Check GitHub issues', '看 GitHub issues'),
        L(
          'Review GitHub issues and new bug-system tickets assigned to me; summarize priorities and suggest next steps.',
          '查看指派給我的 GitHub issues 與 bug system 新單，摘要優先順序並建議下一步。',
        ),
      ),
      routine(
        'r-review',
        L('Code review patrol', 'Code review 巡邏'),
        '30 * * * *',
        'rev-lead',
        L('Check code reviews', '看 code review'),
        L(
          'Review new PRs and review comments naming me; write review drafts and wait for my approval before commenting.',
          '查看新的 PR 與指名我的 review comments，寫 review 草稿，等我批准再留言。',
        ),
        true,
      ),
      routine(
        'r-news',
        L('News patrol', '新聞巡邏'),
        '0 8,12,17 * * *',
        'news-1',
        L('Find news', '找新聞'),
        L(
          'Patrol news sources, pick what is worth reading, hand off for dedup and ranking.',
          '巡邏新聞來源，挑出值得看的，交給篩選員去重排序。',
        ),
      ),
    ],
    approvals: [],
    audit: [],
  };
}

function emp(
  id: string,
  name: string,
  title: string,
  departmentId: string,
  managerId: string | null,
  isLead: boolean,
  defaultModelId: string,
  color: string,
) {
  const all = [
    'mock',
    'claude-sonnet',
    'claude-opus',
    'cursor-auto',
    'antigravity',
    'gemini-flash',
    'internal-opencode',
    'internal-openai',
  ];
  return {
    id,
    name,
    title,
    departmentId,
    managerId,
    isLead,
    defaultModelId,
    allowedModelIds: all,
    // Never seed mock as a fallback: a failed real run must fail visibly,
    // not silently "complete" with fake output. Users may add mock explicitly.
    fallbackModelIds: [],
    workspace: '',
    status: 'idle' as const,
    currentTaskId: null,
    color,
  };
}

function routine(
  id: string,
  name: string,
  cron: string,
  employeeId: string,
  title: string,
  prompt: string,
  outward = false,
) {
  return {
    id,
    name,
    cron,
    employeeId,
    title,
    prompt,
    outward,
    confidential: false,
    enabled: false,
    lastRunMinute: null,
    lastRunAt: null,
  };
}

/**
 * True when the persisted state holds a real company rather than the
 * untouched fresh seed. Installs from before the setup wizard have no
 * `meta.companyCreated` and may still carry the default company name, so
 * existence is judged by the data itself: any task/approval, any audit
 * entry beyond one-time migrations, or an organization / routine set /
 * model catalog that differs from the seed (either locale). Used to make
 * sure closing the wizard or applying a template can never silently
 * switch or replace a company the user already built (#22).
 */
export function hasExistingData(state: OfficeState): boolean {
  if (state.meta?.companyCreated === true) return true;
  if (state.companyName && !['My Company', '我的公司'].includes(state.companyName)) return true;
  if (state.tasks.length > 0 || state.approvals.length > 0) return true;
  // Migration and wizard key-save entries alone do not make a company:
  // during a true first run the key is saved before the template step.
  if (
    state.audit.some(
      (a) =>
        a.action !== 'config.migrated' &&
        a.action !== 'setup.saved' &&
        // Connecting services / choosing a default brain during the wizard
        // is not company data yet (#41).
        !a.action.startsWith('service.'),
    )
  )
    return true;
  const fingerprint = (s: OfficeState) =>
    JSON.stringify({
      departments: s.departments.map((d) => [d.id, d.name, d.floor, d.confidentialOnlyInternal]),
      employees: s.employees.map((e) => [
        e.id,
        e.name,
        e.title,
        e.departmentId,
        e.managerId,
        // The wizard moves mock-default employees onto the setup model when
        // a key is saved; that alone is still the untouched seed company.
        e.defaultModelId === 'setup-model' || e.defaultModelId.startsWith('svc-') ? 'mock' : e.defaultModelId,
        e.workspace,
      ]),
      routines: s.routines.map((r) => [r.id, r.name, r.cron, r.employeeId, r.enabled]),
      models: s.models
        .filter((m) => m.id !== 'setup-model' && !m.id.startsWith('svc-'))
        .map((m) => [m.id, m.adapter, m.model]),
    });
  const current = fingerprint(state);
  return current !== fingerprint(seedState('en')) && current !== fingerprint(seedState('zh-TW'));
}
