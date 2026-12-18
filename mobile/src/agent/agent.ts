// Agent 循环：模型 ↔ 电脑工具（MCP）。不依赖 React Native，可在 Node 中测试。
//
// 流程：调用模型 → 有工具调用就经 USB 让电脑执行 → 把结果交回模型 → 直到模型给出最终回答。
// 同时连着多台电脑时，同一轮里不同电脑的工具调用同时执行（AgentTools.group 分组），同一台按顺序。
// 截图：模型支持图片时作为图片发给模型（只保留最近一张）；不支持时改用文字识别结果（describeImage）。

import type { ToolContent, ToolInfo, ToolResult } from '../protocol/types';
import { chat, LlmError, type ChatMessage, type ContentPart, type FetchLike, type LlmConfig, type ToolSpec, type UsageStats } from './llm';

export interface AgentTools {
  list(): ToolInfo[];
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  /** 并发分组：同一轮的工具调用，同组按顺序执行、不同组同时执行。不提供时全部按顺序 */
  group?(name: string, args: Record<string, unknown>): string;
}

export interface ComputerInfo {
  host: string;
  os: string;
}

export type AgentEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_start'; id: string; name: string; args: Record<string, unknown>; summary: string }
  | {
      type: 'tool_end';
      id: string;
      name: string;
      isError: boolean;
      summary: string;
      image?: { data: string; mimeType: string };
    }
  | { type: 'notice'; text: string }
  /** 每次请求模型后的用量与速度；sub 为子代理的请求（只计入用量，不是当前对话的上下文长度） */
  | { type: 'usage'; stats: UsageStats; sub?: boolean }
  /** 子代理（parentId 是主代理里那次 subagent 调用的 id）执行的步骤 */
  | { type: 'sub_step'; parentId: string; step: { id: string; name: string; summary: string; status: 'running' | 'ok' | 'error' } };

export interface AgentOptions {
  llm: LlmConfig;
  fetch: FetchLike;
  supportsVision: boolean;
  supportsTools: boolean;
  /** 可用的工具；不支持工具时为 null */
  tools: AgentTools | null;
  /** 电脑是否已连接（tools 里是否含电脑工具），默认 true；为 false 时只有手机端工具和扩展 */
  pcConnected?: boolean;
  /** 扩展（Skill / MCP）的说明；传函数时每一步重新获取（刚安装的扩展立即生效） */
  extensionPrompt?: string[] | (() => string[]);
  computer?: ComputerInfo | null;
  /** 同时连着的多台电脑（两台及以上时才传；host 是工具 pc 参数里的电脑名） */
  computers?: ComputerInfo[];
  /** 用户为当前模型填写的系统提示词，加在内置提示词之后 */
  customPrompt?: string;
  /** 替换内置的系统提示词（电脑端界面里的助手用自己的提示词）；canSee 为模型当前能否看图片 */
  systemPrompt?: (canSee: boolean) => string;
  signal?: AbortSignal;
  /** 最多执行多少轮工具调用，默认 40 */
  maxSteps?: number;
  /**
   * 模型不支持图片时，把截图转成文字（手机端 OCR）。返回 null 表示无法识别。
   * context 是同一个工具返回的说明文字（screen_capture 的说明里有截图→屏幕坐标的换算公式）。
   */
  describeImage?: (data: string, mimeType: string, context?: string) => Promise<string | null>;
  onEvent?: (e: AgentEvent) => void;
  /** 能不能用子代理（subagent 工具），默认能；子代理自己不能再开子代理 */
  subagents?: boolean;
}

/** 子代理工具名 */
export const SUBAGENT_TOOL = 'subagent';
/**
 * 子代理不能用的工具：问用户（子代理在后台跑，用户看不到它的上下文）、定时任务和管理扩展（改设置的事留给主代理）、
 * 动键鼠和操作界面（电脑只有一套键鼠，几个子代理同时动会打架，界面操作由主代理自己做）、不能再开子代理。
 */
export const SUBAGENT_BLOCKED = new Set([
  SUBAGENT_TOOL,
  'ask_user',
  'schedule_create',
  'schedule_update',
  'schedule_delete',
  'ext_add_mcp',
  'ext_install_skill',
  'ext_create_skill',
  'ext_toggle',
  'ext_remove',
  'input_mouse',
  'input_keyboard',
  'ui_act',
  'window_activate',
  'clipboard_write',
]);
/** 子代理最多执行多少步、同时最多几个 */
export const SUBAGENT_MAX_STEPS = 30;
export const SUBAGENT_PARALLEL = 4;

const SUBAGENT_SPEC: ToolSpec = {
  type: 'function',
  function: {
    name: SUBAGENT_TOOL,
    description:
      '把一个独立的子任务交给子代理：子代理从零开始（看不到当前对话），能用命令、文件、联网搜索、读网页等工具，做完只把总结报告交回来，中间的大量输出不占你的上下文。' +
      '适合：查资料、读很多文件或日志、排查某一个方向的问题、几件互不依赖的事（同一轮发出多个 subagent 会同时执行，最多 4 个）。' +
      '子代理不能问用户、不能动鼠标键盘和操作界面（这些你自己做）、不能再开子代理。一两步就能做完的事自己做，不要用子代理。',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '子任务的简短名称（4～12 个字），显示给用户看，如「查网卡驱动」「统计大文件」' },
        prompt: {
          type: 'string',
          description:
            '交给子代理的完整任务说明。子代理看不到当前对话，要写清楚：背景（电脑和系统情况、已经知道的信息）、要做什么、做到什么程度就停、最后要汇报什么（路径、版本号、数值、链接、结论）。',
        },
      },
      required: ['description', 'prompt'],
    },
  },
};

const SUBAGENT_PROMPT = [
  '',
  '你现在是子代理：主代理把下面的子任务交给你在后台完成。你看不到用户和主代理的对话，不能问用户，不能动鼠标键盘、不能操作界面（相关工具已去掉，上面提到的也不能用）。',
  '直接用工具完成任务；遇到需要用户决定的事、需要操作界面的事或者做不到的事，不要硬做，在报告里说明。',
  '完成后用简体中文给出简洁的报告：做了什么、结果和结论、关键数据（路径、版本、数值、链接）。不要贴大段原始输出，不要用 p2d-ui 卡片。',
].join('\n');

/** 同一个操作连续几次得到同样的结果时，提醒模型换方法（参考 OpenHands 的卡住检测） */
const REPEAT_LIMIT = 3;

const OLD_IMAGE_TEXT = '[较早的截图已省略]';
const NO_VISION_TEXT = '[图片：当前模型无法识别图片]';
/** 工具截图消息的开头，用来与用户上传的图片区分 */
export const SCREENSHOT_MARKER = '以下是工具返回的截图：';

function osName(os?: string): string {
  if (os === 'windows') return 'Windows';
  if (os === 'linux') return 'Linux（银河麒麟等）';
  if (os === 'darwin') return 'macOS';
  return os || '未知系统';
}

/** 系统大类：命令语法、排查办法按它区分（旧版或未知的按 Windows 处理） */
type OsKind = 'win' | 'linux' | 'mac';
const osKind = (os: string): OsKind => (os === 'linux' ? 'linux' : os === 'darwin' ? 'mac' : 'win');
const KIND_NAME: Record<OsKind, string> = { win: 'Windows 电脑', linux: 'Linux 电脑', mac: 'Mac' };

/** 按连着的电脑的系统挑出对应的说明：只有一种系统时直接用，几种系统时每种前面标上系统名 */
function perKind(oses: string[], text: Record<OsKind, string[]>, prefix: string): string[] {
  const kinds = [...new Set(oses.map(osKind))];
  if (kinds.length === 1) return text[kinds[0]].map((t) => `${prefix}${t}`);
  return kinds.flatMap((k) => text[k].map((t) => `${prefix}${KIND_NAME[k]}${t}`));
}

export function buildSystemPrompt(
  opts: Pick<
    AgentOptions,
    'computer' | 'computers' | 'supportsVision' | 'tools' | 'supportsTools' | 'customPrompt' | 'pcConnected' | 'extensionPrompt'
  >,
): string {
  const lines: string[] = [];
  const toolsOn = !!opts.tools && opts.supportsTools;
  const connected = toolsOn && opts.pcConnected !== false;
  const multi = opts.computers && opts.computers.length > 1 ? opts.computers : null;
  const oses = multi ? [...new Set(multi.map((c) => c.os))] : [opts.computer?.os ?? ''];
  if (connected) {
    const c = opts.computer;
    if (multi) {
      lines.push(
        `你是运行在用户手机上的 AI 助手，同时连接着用户的 ${multi.length} 台电脑：${multi.map((m) => `「${m.host}」（${osName(m.os)}）`).join('、')}。`,
        '多台电脑：',
        '- 每个电脑工具都有 pc 参数，填电脑名，指定在哪台电脑上执行。用户说了在哪台就只操作那台；说「都」「每台」「同时」「两台」时每台各做一次。',
        '- 同一轮里调用不同电脑的工具会同时执行：几台电脑做同样的事时，在同一轮里把每台的调用一起发出；同一台电脑上的操作按顺序执行。',
        '- 用户没说在哪台、也不能从上下文判断时，先用 ask_user 问清楚，不要猜。',
        '- 工具结果开头的【电脑名】表示结果来自哪台电脑；汇报时分别说明每台电脑的情况。',
        '- 在两台电脑之间传文件用 pc_copy_file（经手机中转，保存到目标电脑的「下载/P2D」目录，需要时再用命令移动）。',
        '工作方式：',
      );
    } else {
      lines.push(
        `你是运行在用户手机上的 AI 助手，通过 USB 数据线或局域网 WiFi 连接并操作用户的电脑${c ? `（${c.host}，${osName(c.os)}）` : ''}。`,
        '工作方式：',
      );
    }
    lines.push(
      '- 直接使用工具完成任务，不要只给建议。每一步只做必要的操作，根据结果再决定下一步。',
      '- 不了解电脑环境时先调用 sys_info（可获得桌面路径、显示器等信息）。',
      '- 文件：使用绝对路径；修改已有文件优先用 fs_edit；fs_delete 会把文件移到回收站。',
      '- 命令没执行完就返回、结果里有「后台编号 #N」时（等得久、打开了窗口或停在等输入），按结果里的提示用 shell_job 等待或结束它，不要把同一条命令再执行一遍。',
      '- 要查很多资料、读很多文件或日志，或者有几件互不依赖的事时，可以用 subagent 交给子代理（同一轮发出多个会同时做），子代理只把结论交回来；一两步能做完的事自己做。',
    );
    const linuxCmd = '使用 bash 语法。需要 root 的命令设置 shell_exec 的 admin: true（不要写 sudo），电脑上会弹出密码框，提醒用户在电脑上输入密码。';
    const winCmd =
      '使用 cmd 语法（Win7 自带 PowerShell 2.0，功能有限）。需要管理员权限的命令设置 shell_exec 的 admin: true，电脑上会弹出 UAC 授权框，提醒用户在电脑上点「是」。';
    const macCmd =
      '使用 zsh 语法。需要管理员权限的命令设置 shell_exec 的 admin: true（不要写 sudo），电脑上会弹出密码框，提醒用户在电脑上输入密码。打开程序用 open -a "程序名"。Mac 没有控件树（ui_tree、ui_act、window_activate 不可用），界面操作用截图 + input_mouse；快捷键用 cmd（Command）而不是 ctrl，如 cmd+c、cmd+v、cmd+space（聚焦搜索）。';
    lines.push(...perKind(oses, { win: [winCmd], linux: [linuxCmd], mac: [macCmd] }, '- 命令：'));
    lines.push(
      '- 打开或操作某个程序（如微信、QQ）时，直接用 window_activate：窗口最小化会还原，关到托盘里的会点托盘图标打开，没在运行会自动从开始菜单找到并启动，已经在运行的不会重复启动。不要先用 shell_exec 查进程、找安装位置或启动；只有 window_activate 说找不到这个程序时，才用 shell_exec 按完整路径启动。不要因为看不到窗口就再次启动，微信、QQ 等会多开，弹出新的登录窗口（提示「该账号已登录」）。',
      '- 操作界面优先用控件树：ui_tree 读出窗口里的按钮、输入框、菜单、列表项等（名称和屏幕坐标，没有文字的图标也有名称），ui_act 按名称直接点击、填写、展开，比按坐标点更准；读不到元素的程序（游戏、远程桌面、自绘界面）再用截图 + input_mouse。',
      '- 每步操作后确认结果（ui_tree 或截图）。同一个位置点了两次还没有反应，不要继续重复点：换一种方式（ui_act、键盘快捷键、先 window_activate），或者截图看看是不是有弹窗挡住。',
    );
    if (opts.supportsVision) {
      lines.push(
        '- 看屏幕：screen_capture 截图（默认截前台窗口所在的显示器；有多个显示器时结果里会列出，要看别的屏传 display）。按截图点击时 input_mouse 传 coords="screenshot"，x、y 直接填截图上看到的像素坐标（电脑端自动换算成屏幕坐标，不要自己算，也不用管系统缩放）；ui_tree 返回的坐标是屏幕坐标，不传 coords。',
        '- 点准：要点的按钮、图标很小或上次点偏了，先用 screen_capture 的 region（[x, y, 宽, 高]，最近一次截图上的像素）放大那一块，在放大图上找准位置再按 coords="screenshot" 点。input_mouse 点击后会说明点的位置是什么控件，和想点的不一样就调整，不要原样重复点。操作后再截图确认结果。',
      );
    } else {
      lines.push(
        '- 当前模型看不到图片：优先用命令和文件工具完成任务。必须操作界面时，screen_capture 会返回截图的文字识别结果：每行「(x, y) 文字」，坐标已换算成屏幕坐标，可直接用 input_mouse 点击；图标、颜色等没有文字的内容识别不到。操作后再截图确认结果。',
      );
    }
    lines.push(...repairGuide(oses));
    lines.push(
      '- 删除或覆盖重要文件、结束进程、关机重启等不可逆操作前，先用一句话说明你要做什么。',
      '- 工具返回「没有权限」时，告诉用户需要在手机「设置 → 电脑权限」里开启哪一项，不要反复重试。',
    );
  } else if (toolsOn) {
    lines.push(
      '你是运行在用户手机上的 AI 助手，可以通过 USB 数据线或局域网 WiFi 操作用户的电脑。',
      '电脑当前未连接，电脑上的工具（命令、文件、屏幕、键鼠）暂不可用；可以用手机端的工具（联网搜索、读网页、MCP 服务、Skill 说明、定时任务）完成不需要电脑的事。需要操作电脑时，提醒用户用数据线连接电脑（连过一次后，在同一 WiFi 下也会自动连上）。',
    );
  } else {
    lines.push(
      '你是运行在用户手机上的 AI 助手，可以通过 USB 数据线或局域网 WiFi 操作用户的电脑。',
      opts.tools
        ? '当前模型不支持工具调用，无法操作电脑，只能回答问题。'
        : '电脑当前未连接，无法操作电脑。需要操作电脑时，请提醒用户用数据线连接电脑（安卓手机要允许 USB 调试，iPhone 要点「信任」并保持 App 在前台），或在「设备」页通过 WiFi 连接配对过的电脑。',
    );
  }
  if (toolsOn) {
    lines.push(
      '',
      '和用户交互：',
      '- 需要用户做决定时（用手机下载还是让电脑下载、多个驱动 / 版本选哪个、是否安装或重启、几种方案选哪种），调用 ask_user 给出 2～6 个选项，等用户点选后再继续；不要在文字里列选项让用户回复。',
      '- 用户要求定期或在某个时间做某事时（如「每天早上 8 点体检」「明天提醒我清理磁盘」），用 schedule_create 创建定时任务（用户说了在哪台 / 哪几台电脑上做时填 pcs），创建后说明下次执行时间；查看、停用、删除用 schedule_list / schedule_update / schedule_delete。',
    );
  }
  lines.push(
    '- 回答中可以用 ```p2d-ui 代码块（内容为 JSON）显示可视化组件，手机会渲染成卡片。只在比纯文字更清楚时使用，普通说明仍用文字。可用组件：',
    '  callout {"type":"callout","tone":"info|success|warning|error","title":"标题","text":"内容"}；',
    '  stats {"type":"stats","items":[{"label":"C 盘可用","value":"172 GB","hint":"共 476 GB","tone":"success"}]}（最多 4 个）；',
    '  progress {"type":"progress","label":"磁盘已用","value":64}；',
    '  steps {"type":"steps","items":[{"title":"下载驱动","status":"done|current|todo|error","detail":"说明"}]}；',
    '  kv {"type":"kv","title":"系统信息","items":[{"label":"系统","value":"Windows 10"}]}；',
    '  buttons {"type":"buttons","items":[{"label":"安装驱动","send":"点击后发给你的话"}]}（任务结束后给出后续操作建议：最多 3 个，手机上排成一行显示，label 简短（一般 4～8 个字），如「查看详情」「清理磁盘」，具体要求写在 send 里）。',
    '  多个组件放进数组：[{...},{...}]。',
  );
  lines.push('- 用户消息末尾的［发送时间 …］是系统附加的手机本地时间，用来理解「今天」「明天」「下周一」，不要在回答里提起它。');
  const ext = typeof opts.extensionPrompt === 'function' ? opts.extensionPrompt() : opts.extensionPrompt;
  if (toolsOn && ext?.length) lines.push(...ext, '');
  lines.push('用简体中文回答，简洁明了。任务完成后简要说明结果。');
  const custom = opts.customPrompt?.trim();
  if (custom) {
    // 放在最后，优先级最高；但不能用来绕过上面的安全规则
    lines.push('', '以下是用户设置的要求（与上面的规则冲突时，安全相关规则仍然优先）：', custom);
  }
  return lines.join('\n');
}

/** 电脑断网、缺驱动 / 缺运行库时的处理办法（手机有网，电脑可能完全没网）。oses：连着的电脑的系统（多台时可能有两种） */
function repairGuide(oses: string[]): string[] {
  const common = [
    '',
    '电脑可能完全没有网络（网卡驱动坏了、没有可用 WiFi、USB 网络共享也用不了），但手机有网。修复规则：',
    '- 不要让电脑自己联网下载。查资料用 web_search / web_fetch，查驱动用 driver_search，下载用 download_to_pc（手机下载后经连接通道传到电脑的「下载/P2D」目录）。',
    '- 只从官方来源下载：微软（microsoft.com、windowsupdate.com、aka.ms）、硬件厂商官网、系统官方软件源。不要从第三方「DLL 下载站」下载单个 DLL。',
    '- 网站有人机验证（Cloudflare 等）时不要尝试绕过：先换其他官方来源；只能从那里下载时，用 ask_user 请用户在手机浏览器手动下载，再在对话里点「＋ → 文件」把文件发过来（会自动传到电脑）。',
    '- Windows 安装前看 download_to_pc 返回的数字签名，应为 Valid 且签名者可信；哈希不一致或签名异常时不要安装。',
    '- 安装驱动、替换系统文件、改系统服务启动方式前，先说明要做什么并等用户同意；替换文件前先备份原文件。',
    '- 先排查能在本地解决的原因（服务没启动、设备被禁用、驱动库里已有驱动、协议栈损坏），确实缺文件时再下载。',
  ];
  const linux = [
    '- 网络排查：ip link、nmcli device status、systemctl status NetworkManager、rfkill list、lspci -nnk / lsusb（看网卡型号和驱动）、dmesg | grep -iE "firmware|eth|wlan"。',
    '- 缺软件包：cat /etc/os-release、dpkg --print-architecture 确认系统和架构；apt-get --print-uris -y install 包名 可离线列出该包及缺失依赖的官方下载地址，逐个 download_to_pc 后用 dpkg -i 安装（admin: true）。',
  ];
  const windows = [
    '- 网络排查：ipconfig /all；netsh interface show interface；sc query 查看 Dhcp、Dnscache、NlaSvc、netprofm、Netman、nsi、WlanSvc 等服务；有问题的设备用 wmic path Win32_PnPEntity where "ConfigManagerErrorCode<>0" get Name,DeviceID,ConfigManagerErrorCode（Win7 也可用）。',
    '- 驱动：从 DeviceID 取硬件 ID（如 PCI\\VEN_10EC&DEV_8168）→ driver_search → download_to_pc（catalog_id）→ 解压 .cab：expand -F:* 文件.cab 目标目录 → 安装：Win10 用 pnputil /add-driver 目录\\*.inf /subdirs /install，Win7 用 pnputil -i -a 目录\\*.inf（都要 admin: true）。先用 pnputil -e（Win7）/ pnputil /enum-drivers 看驱动库里是否已有可用驱动。',
    '- 协议栈损坏：netsh winsock reset、netsh int ip reset（admin: true，需重启生效，重启前征得用户同意）。',
    '- 缺 DLL 先判断属于哪个运行库：vcruntime140*.dll、msvcp140*.dll、mfc140*.dll → VC++ 2015-2022 运行库（微软官方地址 https://aka.ms/vc14/vc_redist.x64.exe 或 https://aka.ms/vc14/vc_redist.x86.exe，按程序位数选；Win7 装不上时用 web_search 查仍支持 Win7 的版本）；msvcr120/msvcp120 → VC++ 2013；msvcr110 → VC++ 2012；api-ms-win-crt-*.dll（Win7）→ 补丁 KB2999226（用 driver_search 搜 KB 编号）；d3dx9_*、xinput1_3、d3dcompiler_43 → DirectX 9.0c 运行库（June 2010）；mscoree / .NET 报错 → .NET Framework 离线安装包。安装程序用静默参数（如 vc_redist /install /quiet /norestart）。',
  ];
  const mac = [
    '- 网络排查：networksetup -listallhardwareports、ifconfig、scutil --dns、networksetup -getinfo Wi-Fi、system_profiler SPNetworkDataType。',
    '- 安装软件：从官网下载 .dmg / .pkg（download_to_pc），.dmg 用 hdiutil attach 挂载后把 .app 复制到 /Applications，.pkg 用 installer -pkg 文件 -target /（admin: true）。',
  ];
  const kinds = [...new Set(oses.map(osKind))];
  const text: Record<OsKind, string[]> = { win: windows, linux, mac };
  if (kinds.length === 1) return [...common, ...text[kinds[0]]];
  return [...common, ...kinds.flatMap((k) => [`- ${KIND_NAME[k]}：`, ...text[k]])];
}

export function toToolSpecs(tools: ToolInfo[]): ToolSpec[] {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
    },
  }));
}

/** 给界面显示的参数摘要 */
export function summarizeArgs(name: string, args: Record<string, unknown>): string {
  // 多台电脑时参数里有 pc（电脑名）：摘要前面标上
  if (typeof args.pc === 'string' && args.pc) {
    const { pc, ...rest } = args;
    return `[${pc}] ${summarizeArgs(name, rest)}`;
  }
  const s = (v: unknown) => (typeof v === 'string' ? v : v === undefined ? '' : JSON.stringify(v));
  switch (name) {
    case 'shell_exec':
      return args.admin ? `[管理员] ${s(args.command)}` : s(args.command);
    case 'shell_job': {
      const act = s(args.action) || 'wait';
      if (act === 'list') return '后台命令列表';
      return `${act === 'kill' ? '结束' : '等待'}后台命令 #${s(args.id)}`;
    }
    case SUBAGENT_TOOL:
      return s(args.description) || s(args.prompt).slice(0, 40);
    case 'input_mouse': {
      const kind = args.coords === 'screenshot' ? ' 截图坐标' : args.coords === 'relative' ? ' 相对位置' : '';
      const pos = args.x !== undefined ? ` (${args.x}, ${args.y})${kind}` : '';
      return `${s(args.action)}${pos}`;
    }
    case 'window_activate':
      return s(args.name);
    case 'input_keyboard':
      return args.action === 'key' ? s(args.keys) : `输入「${s(args.text).slice(0, 40)}」`;
    case 'screen_capture':
      if (Array.isArray(args.region)) return `放大 ${args.region.join(', ')}`;
      return args.display !== undefined ? `显示器 ${args.display}` : '当前屏幕';
    case 'ui_tree':
      if (args.list_windows) return '所有窗口';
      return [s(args.window) || '前台窗口', s(args.name) && `「${s(args.name)}」`, s(args.type)].filter(Boolean).join(' · ');
    case 'ui_act': {
      const verb: Record<string, string> = {
        click: '点击',
        set_value: '填写',
        focus: '聚焦',
        toggle: '切换',
        expand: '展开',
        collapse: '收起',
      };
      return `${verb[s(args.action)] ?? s(args.action)}「${s(args.name)}」`;
    }
    case 'sys_info':
      return '系统信息';
    case 'web_search':
    case 'driver_search':
      return s(args.query);
    case 'web_fetch':
      return s(args.url);
    case 'ask_user':
      return s(args.question);
    case 'schedule_create':
    case 'schedule_update':
      return s(args.name) || s(args.id);
    case 'schedule_delete':
      return s(args.id);
    case 'schedule_list':
      return '定时任务列表';
    case 'download_to_pc':
      return args.catalog_id ? `微软更新目录 ${s(args.catalog_id)}` : s(args.url);
    case 'skill_read':
      return `${s(args.name)}${args.path ? ` / ${s(args.path)}` : ''}`;
    case 'skill_run':
      return `${s(args.name)} / ${s(args.script)}${args.admin ? ' [管理员]' : ''}`;
    case 'ext_add_mcp':
      return s(args.name) || s(args.url) || 'JSON 配置';
    case 'ext_install_skill':
      return s(args.url);
    case 'ext_create_skill':
    case 'ext_toggle':
    case 'ext_remove':
      return s(args.name);
    case 'ext_list':
      return '扩展列表';
    default:
      if (typeof args.path === 'string') return args.path;
      return Object.values(args).map(s).join(' ').slice(0, 80);
  }
}

/** 给界面显示的结果摘要 */
function summarizeResult(name: string, text: string): string {
  // 子代理的报告：电脑端点开那一步能看到
  if (name === SUBAGENT_TOOL) return text.trim().slice(0, 1500);
  if (name === 'sys_info') {
    try {
      const j = JSON.parse(text);
      return [j.hostname, j.os_version].filter(Boolean).join(' · ') || firstLine(text);
    } catch {
      // 不是 JSON 时按普通文字处理
    }
  }
  return firstLine(text);
}

function firstLine(text: string, max = 160): string {
  const t =
    text
      .trim()
      .split('\n')
      .find((l) => l.trim()) ?? '';
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function isScreenshotMessage(m: ChatMessage): boolean {
  return Array.isArray(m.content) && m.content[0]?.type === 'text' && m.content[0].text === SCREENSHOT_MARKER;
}

/**
 * 控制发给模型的图片数量：工具截图只保留最近 keep 条消息里的；用户上传的图片保留最近 keepUser 条消息里的。
 * 其余图片替换为文字，避免上下文越来越大。
 */
export function pruneImages(messages: ChatMessage[], keep = 1, keepUser = 3): ChatMessage[] {
  let shots = 0;
  let uploads = 0;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (!Array.isArray(m.content)) continue;
    if (!m.content.some((p) => p.type === 'image_url')) continue;
    const screenshot = isScreenshotMessage(m);
    if (screenshot ? shots++ < keep : uploads++ < keepUser) continue;
    out[i] = {
      ...m,
      content: m.content.map((p): ContentPart => (p.type === 'image_url' ? { type: 'text', text: OLD_IMAGE_TEXT } : p)),
    };
  }
  return out;
}

/** 去掉全部图片（模型不支持图片时） */
function stripAllImages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url')
      ? { ...m, content: m.content.map((p): ContentPart => (p.type === 'image_url' ? { type: 'text', text: NO_VISION_TEXT } : p)) }
      : m,
  );
}

const hasImages = (messages: ChatMessage[]) =>
  messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));

/** 400 错误是否表示模型不接受图片输入 */
function isVisionUnsupported(e: unknown): boolean {
  return (
    e instanceof LlmError &&
    (e.status === 400 || e.status === 422) &&
    /image|vision|multimodal|多模态|图片|图像|unknown variant|content.*(type|array)|expected.*string/i.test(e.message)
  );
}

class AbortedError extends Error {
  constructor() {
    super('已停止');
    this.name = 'AbortError';
  }
}

const toolText = (text: string, isError = false): ToolResult => ({ content: [{ type: 'text', text }], isError });

/** 消息里的文字（多段内容时只取文字部分） */
function messageText(m: ChatMessage | undefined): string {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
  return '';
}

/**
 * 运行子代理：从零开始的对话（只有任务说明），工具去掉 SUBAGENT_BLOCKED，最多 SUBAGENT_MAX_STEPS 步；
 * 步数用完还没给报告时再给一次机会，要它根据已有结果写报告。只把最后的报告交回主代理。
 */
async function runSubagent(callId: string, args: Record<string, unknown>, opts: AgentOptions): Promise<ToolResult> {
  const desc = typeof args.description === 'string' ? args.description.trim() : '';
  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) return toolText('需要 prompt：交给子代理的完整任务说明', true);
  const parent = opts.tools!;
  const tools: AgentTools = {
    list: () => parent.list().filter((t) => !SUBAGENT_BLOCKED.has(t.name)),
    call: (name, a, signal) =>
      SUBAGENT_BLOCKED.has(name)
        ? Promise.resolve(toolText(`子代理不能用 ${name}，这件事在报告里说明，交给主代理`, true))
        : parent.call(name, a, signal),
    group: parent.group ? (name, a) => parent.group!(name, a) : undefined,
  };
  const base = (canSee: boolean) =>
    opts.systemPrompt ? opts.systemPrompt(canSee) : buildSystemPrompt({ ...opts, tools, supportsVision: canSee });
  const started = Date.now();
  const summaries = new Map<string, string>();
  let steps = 0;
  const childOpts: AgentOptions = {
    ...opts,
    tools,
    subagents: false,
    maxSteps: SUBAGENT_MAX_STEPS,
    systemPrompt: (canSee) => `${base(canSee)}\n${SUBAGENT_PROMPT}`,
    onEvent: (e) => {
      if (e.type === 'usage') {
        opts.onEvent?.({ type: 'usage', stats: e.stats, sub: true });
      } else if (e.type === 'tool_start') {
        steps++;
        summaries.set(e.id, e.summary);
        opts.onEvent?.({ type: 'sub_step', parentId: callId, step: { id: e.id, name: e.name, summary: e.summary, status: 'running' } });
      } else if (e.type === 'tool_end') {
        const summary = e.isError ? e.summary : (summaries.get(e.id) ?? e.summary);
        opts.onEvent?.({
          type: 'sub_step',
          parentId: callId,
          step: { id: e.id, name: e.name, summary, status: e.isError ? 'error' : 'ok' },
        });
      }
    },
  };
  const history: ChatMessage[] = [{ role: 'user', content: prompt }];
  let r = await runAgent(history, childOpts);
  let added = r.added;
  if (r.error) {
    if (r.error.name === 'AbortError' || opts.signal?.aborted) throw new AbortedError();
  } else if (added[added.length - 1]?.role !== 'assistant') {
    // 步数用完了（最后是工具结果）：再请求一次，要它根据目前的结果写报告
    const more = await runAgent(
      [...history, ...added, { role: 'user', content: '步数已经用完。不要再调用工具，根据目前得到的结果写报告：完成了什么、还差什么。' }],
      { ...childOpts, maxSteps: 1 },
    );
    if (more.error && (more.error.name === 'AbortError' || opts.signal?.aborted)) throw new AbortedError();
    added = [...added, ...more.added];
    r = more;
  }
  const report = messageText([...added].reverse().find((m) => m.role === 'assistant' && messageText(m).trim())).trim();
  const secs = Math.round((Date.now() - started) / 1000);
  const head = `子代理「${desc || '子任务'}」${r.error ? '出错停止' : '完成'}（${steps} 步，用时 ${secs} 秒）。`;
  if (report) return toolText(`${head}报告：\n${report}${r.error ? `\n（出错：${r.error.message}）` : ''}`);
  const lastTool = [...added].reverse().find((m) => m.role === 'tool');
  const tail = messageText(lastTool).slice(0, 2000);
  return toolText(`${head}没有给出报告${r.error ? `，出错：${r.error.message}` : ''}。${tail ? `最后一步的结果：\n${tail}` : ''}`, true);
}

/**
 * 运行 Agent。history 为完整对话（含刚发出的用户消息，不含系统提示）。
 * 返回本次新增的消息（助手消息、工具结果、截图消息），即使中途停止或出错，返回的消息也保持合法顺序。
 */
export async function runAgent(history: ChatMessage[], opts: AgentOptions): Promise<{ added: ChatMessage[]; error?: Error }> {
  const added: ChatMessage[] = [];
  const emit = (e: AgentEvent) => opts.onEvent?.(e);
  const maxSteps = opts.maxSteps ?? 40;
  const useTools = !!opts.tools && opts.supportsTools;
  const useSubagents = useTools && opts.subagents !== false;
  // 模型实际不支持图片时（接口返回 400），本次运行改为不带图片
  let visionOk = true;
  // 同一个操作（工具 + 参数）上次的结果和连续得到同样结果的次数
  const seen = new Map<string, { result: string; count: number }>();
  // 同时运行的子代理不超过 SUBAGENT_PARALLEL 个
  let subActive = 0;
  const subQueue: (() => void)[] = [];
  const subAcquire = async () => {
    if (subActive < SUBAGENT_PARALLEL) {
      subActive++;
      return;
    }
    await new Promise<void>((r) => subQueue.push(r)); // 名额由 subRelease 直接转过来
  };
  const subRelease = () => {
    const next = subQueue.shift();
    if (next) next();
    else subActive--;
  };
  // 这次运行里转到后台、还没结束的命令（电脑名 → 后台编号）：用户点停止时一并结束。打开了窗口的程序不算（那是用户要用的）
  const jobs = new Map<string, { pc?: string; id: number }>();
  const trackJob = (text: string, args: Record<string, unknown>) => {
    const pc = typeof args.pc === 'string' ? args.pc : undefined;
    const m = text.match(/后台编号 #(\d+)/) ?? text.match(/后台命令 #(\d+) 已结束/);
    if (!m) return;
    const id = Number(m[1]);
    const key = `${pc ?? ''}#${id}`;
    if (/后台命令 #\d+ 已结束|打开了窗口/.test(text)) jobs.delete(key);
    else jobs.set(key, { pc, id });
  };
  const killJobs = () => {
    for (const { pc, id } of jobs.values()) {
      void opts.tools?.call('shell_job', { action: 'kill', id, ...(pc ? { pc } : {}) }).catch(() => undefined);
    }
    jobs.clear();
  };

  try {
    for (let step = 0; ; step++) {
      if (opts.signal?.aborted) throw new AbortedError();
      if (step >= maxSteps) {
        emit({ type: 'notice', text: `已连续执行 ${maxSteps} 步，先停下来。可以回复「继续」让我接着做。` });
        break;
      }
      // 每一步重新取工具和系统提示词：本次运行中刚安装的 MCP / Skill 下一步就能用
      const tools = useTools ? toToolSpecs(opts.tools!.list()) : undefined;
      if (tools && useSubagents) tools.push(SUBAGENT_SPEC);
      // 模型实际不接受图片时，提示词和截图处理都按「看不到图片」来（改用文字识别）
      const canSee = opts.supportsVision && visionOk;
      const system: ChatMessage = {
        role: 'system',
        content: opts.systemPrompt ? opts.systemPrompt(canSee) : buildSystemPrompt({ ...opts, supportsVision: canSee }),
      };
      const pruned = pruneImages([...history, ...added]);
      const callModel = (msgs: ChatMessage[]) =>
        chat(
          opts.llm,
          [system, ...msgs],
          opts.fetch,
          {
            onText: (delta) => emit({ type: 'text', delta }),
            onReasoning: (delta) => emit({ type: 'reasoning', delta }),
          },
          { tools, signal: opts.signal },
        );
      let result;
      if (!visionOk) {
        result = await callModel(stripAllImages(pruned));
      } else {
        try {
          result = await callModel(pruned);
        } catch (e) {
          if (!hasImages(pruned) || !isVisionUnsupported(e)) throw e;
          visionOk = false;
          emit({ type: 'notice', text: '当前模型不支持图片输入，已改为不带图片继续。可在「设置 → 模型」关闭「支持图片」。' });
          result = await callModel(stripAllImages(pruned));
        }
      }
      const { message, stats } = result;
      emit({ type: 'usage', stats });
      added.push(message);
      const calls = message.tool_calls ?? [];
      if (!calls.length) break;

      // 执行工具：同一台电脑上的操作有先后顺序，按顺序执行；同时连着多台电脑时，不同电脑的操作同时执行
      const canSeeNow = () => opts.supportsVision && visionOk;
      const parsed = calls.map((call) => {
        const name = call.function.name;
        let args: Record<string, unknown> = {};
        let parseError: string | null = null;
        try {
          const p = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          args = p && typeof p === 'object' ? p : {};
        } catch {
          parseError = '参数不是合法的 JSON，请重新生成参数';
        }
        return { call, name, args, parseError };
      });
      type Done = { text: string; imgs: { data: string; mimeType: string }[]; isError: boolean };
      const done: Done[] = new Array(calls.length);

      const runOne = async (i: number): Promise<void> => {
        const { call, name, args, parseError } = parsed[i];
        emit({ type: 'tool_start', id: call.id, name, args, summary: summarizeArgs(name, args) });
        if (opts.signal?.aborted) {
          done[i] = { text: '用户已停止', imgs: [], isError: true };
          emit({ type: 'tool_end', id: call.id, name, isError: true, summary: '已停止' });
          return;
        }
        if (parseError || !opts.tools) {
          const text = parseError ?? '电脑未连接';
          done[i] = { text, imgs: [], isError: true };
          emit({ type: 'tool_end', id: call.id, name, isError: true, summary: text });
          return;
        }

        // 看不到图片的模型靠文字识别：截图只传到手机、不发给模型，用更高的分辨率和画质识别更准
        const callArgs =
          name === 'screen_capture' && !canSeeNow() && opts.describeImage
            ? { ...args, max_width: Math.max(Number(args.max_width) || 0, 2560), quality: Math.max(Number(args.quality) || 0, 85) }
            : args;
        let result: ToolResult;
        try {
          if (name === SUBAGENT_TOOL && useSubagents) {
            await subAcquire();
            try {
              result = await runSubagent(call.id, args, opts);
            } finally {
              subRelease();
            }
          } else {
            result = await opts.tools.call(name, callArgs, opts.signal);
          }
        } catch (e) {
          if (opts.signal?.aborted) throw new AbortedError();
          result = { content: [{ type: 'text', text: `调用失败：${(e as Error).message}` }], isError: true };
        }
        const texts = result.content.filter((c): c is Extract<ToolContent, { type: 'text' }> => c.type === 'text').map((c) => c.text);
        const imgs = result.content.filter((c): c is Extract<ToolContent, { type: 'image' }> => c.type === 'image');
        let text = texts.join('\n');
        if (name === 'shell_exec' || name === 'shell_job' || name === 'skill_run') trackJob(text, args);
        const toModel: { data: string; mimeType: string }[] = [];

        for (const img of imgs) {
          // 本步刚发现模型不接受图片时，这一步的截图也改用文字识别
          if (canSeeNow()) {
            toModel.push({ data: img.data, mimeType: img.mimeType });
          } else {
            let described: string | null = null;
            try {
              described = opts.describeImage ? await opts.describeImage(img.data, img.mimeType, texts.join('\n')) : null;
            } catch {
              described = null;
            }
            text += described
              ? `\n截图的文字识别结果：\n${described}`
              : '\n（当前模型看不到图片，且未能识别截图文字。请改用命令、文件等文字类工具获取信息。）';
          }
        }
        // 换成文字识别时，识别结果里给的已经是屏幕坐标：去掉「按截图坐标点击」的说明，免得模型混用两种坐标
        if (imgs.length && !toModel.length) text = text.replace(/\n?点击截图上的位置：[^\n]*/, '');
        // 同一个操作连续几次得到同样的结果：模型在原地打转，提醒它换方法（截图的文字一样但图片可能不同，不算）
        if (name !== 'screen_capture' && name !== SUBAGENT_TOOL) {
          const sig = `${name}\u0000${JSON.stringify(args)}`;
          const prev = seen.get(sig);
          const count = prev && prev.result === text ? prev.count + 1 : 1;
          seen.set(sig, { result: text, count });
          if (count >= REPEAT_LIMIT) {
            const ask = opts.tools.list().some((t) => t.name === 'ask_user');
            text += `\n（提醒：这个操作已经连续 ${count} 次得到同样的结果，再重复也不会变。换一种方法；实在不行就停下来说明卡在哪里${ask ? '，或者用 ask_user 问用户' : ''}。）`;
          }
        }
        done[i] = { text, imgs: toModel, isError: !!result.isError };
        emit({
          type: 'tool_end',
          id: call.id,
          name,
          isError: !!result.isError,
          summary: summarizeResult(name, texts.join('\n')) || (imgs.length ? '已截图' : '完成'),
          image: imgs[0] ? { data: imgs[0].data, mimeType: imgs[0].mimeType } : undefined,
        });
      };

      const groups = new Map<string, number[]>();
      parsed.forEach((p, i) => {
        // 子代理各自一组（同时执行，由 subAcquire 限制个数）
        const key =
          p.name === SUBAGENT_TOOL && !p.parseError
            ? `${SUBAGENT_TOOL}:${i}`
            : p.parseError || !opts.tools?.group
              ? 'main'
              : opts.tools.group(p.name, p.args);
        groups.set(key, [...(groups.get(key) ?? []), i]);
      });
      await Promise.all(
        [...groups.values()].map(async (idxs) => {
          for (const i of idxs) {
            try {
              await runOne(i);
            } catch (e) {
              done[i] = { text: `调用失败：${(e as Error).message}`, imgs: [], isError: true };
            }
          }
        }),
      );

      // 按调用顺序写回结果；截图统一放在下一条消息里，按顺序编号
      const images: { data: string; mimeType: string }[] = [];
      parsed.forEach(({ call }, i) => {
        const d = done[i] ?? { text: '用户已停止', imgs: [], isError: true };
        let text = d.text;
        for (const img of d.imgs) {
          images.push(img);
          text += `\n（截图见下一条消息${images.length > 1 || parsed.length > 1 ? `的第 ${images.length} 张图` : ''}）`;
        }
        added.push({ role: 'tool', tool_call_id: call.id, content: text || (d.isError ? '失败' : '完成') });
      });
      if (images.length) {
        added.push({
          role: 'user',
          content: [
            { type: 'text', text: SCREENSHOT_MARKER },
            ...images.map((img): ContentPart => ({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } })),
          ],
        });
      }
    }
    return { added };
  } catch (e) {
    // 补齐缺失的工具结果，保证对话历史合法（每个 tool_call 都要有对应的 tool 消息）
    const last = added[added.length - 1];
    if (last?.role === 'assistant' && last.tool_calls?.length) {
      for (const c of last.tool_calls) added.push({ role: 'tool', tool_call_id: c.id, content: '用户已停止' });
    } else {
      const answered = new Set(added.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
      const lastAssistant = [...added].reverse().find((m) => m.role === 'assistant' && m.tool_calls?.length);
      for (const c of lastAssistant?.tool_calls ?? []) {
        if (!answered.has(c.id)) added.push({ role: 'tool', tool_call_id: c.id, content: '用户已停止' });
      }
    }
    const err = e as Error;
    const aborted = err?.name === 'AbortError' || opts.signal?.aborted;
    if (aborted) killJobs();
    return { added, error: aborted ? new AbortedError() : err };
  }
}
