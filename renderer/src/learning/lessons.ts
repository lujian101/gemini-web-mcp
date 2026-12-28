import { DEFAULT_RESOLVED_LOCALE, type ResolvedLocale } from "../../../src/core/i18n";

export const cases = {
  read: "读取项目文件",
  write: "修改项目文件",
  outside: "读取未授权目录",
  bridge: "调用外部工具",
  offline: "公网连接失败",
};

const casesEn: Record<Scenario, string> = {
  read: "Read project file",
  write: "Edit project file",
  outside: "Read ungranted folder",
  bridge: "Call external tool",
  offline: "Public connection failed",
};

export type Scenario = keyof typeof cases;
export type Decision = "allow" | "deny" | null;
export type Station = 0 | 1 | 2 | 3;
export interface Step {
  station: Station;
  title: string;
  note: string;
  kind?: "ask" | "stop" | "return";
}

export function getCases(locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): Record<Scenario, string> {
  return locale === "en-US" ? casesEn : cases;
}

const requestsZh: Record<Scenario, string> = {
  read: "读取 README.md，了解项目如何启动。",
  write: "把新版安装步骤写入 README.md。",
  outside: "尝试访问项目之外的私人目录。",
  bridge: "查询接入的外部服务中的一条工单。",
  offline: "请求读取 README.md，但公网入口无法连接。",
};

const requestsEn: Record<Scenario, string> = {
  read: "Read README.md to see how the project starts.",
  write: "Write the updated install steps into README.md.",
  outside: "Try to access a private folder outside the project.",
  bridge: "Look up an issue in a connected external MCP service.",
  offline: "Request README.md, but the public entry cannot be reached.",
};

// 演示只生成可到达的步骤。批准前，时间线和快捷键都无法跳到执行阶段。
export function buildLesson(
  scenario: Scenario,
  decision: Decision,
  locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE
): Step[] {
  const isEn = locale === "en-US";
  const requests = isEn ? requestsEn : requestsZh;
  const steps: Step[] = [
    {
      station: 0,
      title: isEn ? "Web sends a request" : "网页发出请求",
      note: requests[scenario],
    },
  ];
  if (scenario === "offline") {
    steps.push({
      station: 1,
      title: isEn ? "Public connection timed out" : "公网连接超时",
      note: isEn
        ? "The request never reached your computer. Check the public entry and forwarding first."
        : "请求没有到达电脑。先检查公网入口和转发设置。",
      kind: "stop",
    });
    return steps;
  }
  steps.push(
    {
      station: 1,
      title: isEn ? "Forwarded over HTTPS" : "通过加密通道",
      note: isEn
        ? "The public entry forwards the request to your local hub; file permissions are decided locally."
        : "公网入口把请求转发给本机服务，文件权限由本机判断。",
    },
    {
      station: 2,
      title: isEn ? "Local identity check" : "本机核验身份",
      note: isEn
        ? "The token is valid. Next, the hub checks whether the target scope is allowed."
        : "连接凭证有效。接下来还要检查允许操作的范围。",
    }
  );
  switch (scenario) {
    case "outside":
      steps.push({
        station: 2,
        title: isEn ? "Folder outside granted scope" : "目录超出授权范围",
        note: isEn
          ? "Policy denies access to this folder, so the file was never opened."
          : "本例的策略拒绝访问该目录，文件没有打开。",
        kind: "stop",
      });
      return steps;
    case "write":
      steps.push({
        station: 2,
        title: isEn ? "Allow editing README.md?" : "允许修改 README.md 吗？",
        note: isEn
          ? "This project asks before writing. Your simulated choice does not touch any file."
          : "项目要求写入前询问。模拟决定不会改动文件。",
        kind: "ask",
      });
      if (!decision) return steps;
      if (decision === "deny") {
        steps.push({
          station: 2,
          title: isEn ? "Denied on desktop" : "桌面已拒绝",
          note: isEn
            ? "Stopped before writing; the project file stays unchanged."
            : "写入前终止，项目文件保持原样。",
          kind: "stop",
        });
        return steps;
      }
      steps.push({
        station: 3,
        title: isEn ? "Simulated write succeeded" : "模拟写入成功",
        note: isEn
          ? "This write was allowed once. The next operation is checked again."
          : "本次写入已获允许。下次操作仍要重新判断。",
      });
      break;
    case "bridge":
      steps.push(
        {
          station: 2,
          title: isEn ? "Bridge policy allows call" : "桥接策略允许调用",
          note: isEn
            ? "This tool is within the active project scope and allowed without a prompt."
            : "工具属于当前项目可用范围，策略允许直接调用。",
        },
        {
          station: 3,
          title: isEn ? "Upstream tool returned result" : "上游工具完成查询",
          note: isEn
            ? "The hub forwarded the request and the external service returned the issue status."
            : "本机转交请求，外部服务返回工单状态。",
        }
      );
      break;
    case "read":
      steps.push(
        {
          station: 2,
          title: isEn ? "Project allows reads" : "项目允许读取",
          note: isEn
            ? "The target sits inside the granted scope, so the read policy skips the popup."
            : "目标位于授权范围内，读取策略允许跳过桌面审批。",
        },
        {
          station: 3,
          title: isEn ? "Read file contents" : "读取文件内容",
          note: isEn
            ? "The hub reads only the requested README.md."
            : "本机只读取指定的 README.md。",
        }
      );
  }
  steps.push({
    station: 0,
    title: isEn ? "Result returned to web" : "结果沿原路返回",
    note: isEn
      ? "The simulated web client received the tool result. Whether the model adopts it cannot be observed locally."
      : "演示中的网页收到工具结果。本机无法确认模型是否采纳。",
    kind: "return",
  });
  return steps;
}

export const stationInfo = [
  ["谁发起请求？", "Gemini 根据对话选择工具，发出操作请求。网页确认由 Google 管理，本机看不到用户是否点击。"],
  [
    "为什么能从公网进来？",
    "云端不能直连本机地址。默认由 Tailscale Funnel 接收 HTTPS 请求。自备反向代理时，域名、证书和转发由部署者管理。",
  ],
  [
    "谁能拦下操作？",
    "本机依次检查连接凭证、目标范围、安全红线和操作策略。只有需要询问时才弹出审批。网页确认不能越过本机安全红线。",
  ],
  [
    "结果会去哪里？",
    "本机执行已放行的操作，或转交获准的外部工具。结果沿原路返回，活动记录只保留按设置允许记录的内容。",
  ],
];

const stationInfoEn = [
  [
    "Who starts the request?",
    "Gemini picks a tool from the conversation and sends the call. Web confirmation is managed by Google; this machine cannot see whether you clicked it.",
  ],
  [
    "How does traffic reach this machine?",
    "Cloud servers cannot call localhost directly. Tailscale Funnel handles HTTPS by default; with a custom reverse proxy, you manage the domain, TLS certs, and forwarding.",
  ],
  [
    "Who can block an operation?",
    "This machine checks credentials, target scope, redlines, and policies in order. It prompts only when needed. Web confirmation never bypasses local redlines.",
  ],
  [
    "Where does the result go?",
    "The hub runs the allowed operation or forwards it to an approved bridge tool, returns the result, and logs only what your preview settings allow.",
  ],
];

export const approvalInfo = [
  ["网页确认", "Google 管理网页提示。网页同意继续，本机仍能拒绝。"],
  ["本地配对", "首次连接时，本机配对页核对配对码。建立连接不代表获得所有目录的访问权限。"],
  ["桌面审批", "本机按项目策略询问是否允许本次操作。只允许一次不会更改项目策略。"],
  ["写入文件", "只有通过全部检查，工具才能修改指定文件。"],
];

const approvalInfoEn = [
  ["Web Prompt", "Google manages the web prompt. Even if allowed there, your desktop can still deny."],
  ["Local Pairing", "The local pairing page checks your one-time code on first connect. Pairing does not grant access to every folder."],
  ["Desktop Approval", "Your machine asks based on project policy. Allowing once never changes the saved policy."],
  ["Write File", "Only after every check passes can the tool modify the target file."],
];

export function getStationInfo(locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string[][] {
  return locale === "en-US" ? stationInfoEn : stationInfo;
}

export function getApprovalInfo(locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string[][] {
  return locale === "en-US" ? approvalInfoEn : approvalInfo;
}

export function getReturnExplanation(locale: ResolvedLocale = DEFAULT_RESOLVED_LOCALE): string[] {
  return locale === "en-US"
    ? [
        "What happens after the web client receives the result?",
        "The tool output returns to the web page. The model may reference it in its reply, but this machine cannot confirm what it adopts.",
      ]
    : [
        "网页收到结果后会怎样？",
        "工具结果会返回网页。模型可能参考结果生成回答，本机无法确认哪些内容被采用。",
      ];
}
