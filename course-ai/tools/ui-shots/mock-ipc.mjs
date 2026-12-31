/**
 * 浏览器里没有 Tauri 后端：注入一个假的 window.__TAURI_INTERNALS__，按命令名返回
 * 一套「看起来像真在用」的示例数据（三门课、九集、首帧封面、讲稿/章节/摘要/笔记、
 * 课程知识、到期卡片、半年学习记录……），让每个页面都能以有内容的状态截图。
 *
 * 这个函数经 Playwright 的 addInitScript 序列化后在页面里执行：必须完全自包含，
 * 不能引用模块作用域里的任何东西。未处理的命令记在 window.__unknownCmds。
 */
export function installMockIpc({ theme, safeArea }) {
  function readShotMemories() {
    const saved = localStorage.getItem("__shot-memory-data");
    if (saved) return JSON.parse(saved);
    const day = 86_400_000;
    const dayFrom = (offset) => new Date(Date.now() + offset * day).toLocaleDateString("sv-SE");
    const memory = (id, content, origin, ago, courseId = null, courseName = null, expires = null) =>
      ({ id, content, origin, courseId, courseName, expiresOn: expires == null ? null : dayFrom(expires),
        expired: expires != null && expires < 0, createdAt: Date.now() - ago, updatedAt: Date.now() - ago });
    return [
      memory("m1", "在准备 12 月的考研数学，线性代数基础弱", "assistant", 6 * day),
      memory("m2", "喜欢先看直观的例子，再看严格定义", "user", day),
      // 只用在一门课上的：这门课的术语写法。
      memory("m3", "这门课的术语给英文原词，中文写在括号里", "assistant", 2 * day, "c1", "机器学习导论"),
      // 会过去的事：一条还在期限里，一条已经过期（排在最后，不再带）。
      memory("m4", "期末只考前五章", "user", 3 * day, "c1", "机器学习导论", 4),
      memory("m5", "这周先把期中错题过一遍", "assistant", 12 * day, null, null, -5),
    ];
  }

  function readShotSkills() {
    const saved = localStorage.getItem("__shot-skills-data");
    if (saved) return JSON.parse(saved);
    if (localStorage.getItem("__shot-skills") !== "1") return [];
    return [
      { id: "s1", name: "费曼", instruction: "用费曼学习法讲给我听：先打一个生活里的比方，再讲准确的定义，最后指出最容易误解的一点。不要堆术语。", created_at: 1, updated_at: 1 },
      { id: "s2", name: "考前速记", instruction: "整理成考前速记清单：只留必须记住的定义、公式和结论，每条一行。", created_at: 2, updated_at: 2 },
    ];
  }
  // 系统语音：无头浏览器没有声音，装一个只有一个中文声音、从不念完的假引擎，
  // 「讲一遍」按钮才会出现，点了停在第一句，截图里能看到那一行被标出来。
  try {
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [{ lang: "zh-CN", name: "婷婷", localService: true, default: true, voiceURI: "tingting" }],
        speak: () => {},
        cancel: () => {},
        pause: () => {},
        resume: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
    // 真的 SpeechSynthesisUtterance 不收假声音对象，一并换掉。
    window.SpeechSynthesisUtterance = class {
      constructor(text) {
        this.text = text;
      }
    };
  } catch {
    // 改不了就照真实情况：没有声音时不放朗读按钮
  }
  // 模拟真机安全区：iOS 上页面读 env()（浏览器里恒为 0），直接写 --native-inset-*；
  // Android 上页面会经 system_bar_insets 重取一遍，下面的 handler 返回同一组值。
  if (safeArea) {
    const applySafeArea = () => {
      for (const [side, value] of Object.entries(safeArea)) {
        document.documentElement.style.setProperty(`--native-inset-${side}`, `${value}px`);
      }
    };
    // WebKit 跑 init script 时 <html> 还没建出来（Chromium 已经有了），等它插进文档再写。
    if (document.documentElement) applySafeArea();
    else {
      new MutationObserver((_, observer) => {
        if (!document.documentElement) return;
        observer.disconnect();
        applySafeArea();
      }).observe(document, { childList: true });
    }
  }
  const now = Date.now();
  const DAY = 86_400_000;
  const dayKey = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };

  // —— 课程与视频 ——
  const courses = [
    { id: "c1", name: "机器学习导论", root_path: "/Courses/ML", cover_image: null, created_at: now, updated_at: now, video_count: 9, sort_order: 0, color: null },
    { id: "c2", name: "线性代数的本质", root_path: "/Courses/LA", cover_image: null, created_at: now, updated_at: now, video_count: 6, sort_order: 1, color: "teal" },
    { id: "c3", name: "操作系统：三个简单部分", root_path: "/Courses/OS", cover_image: null, created_at: now, updated_at: now, video_count: 12, sort_order: 2, color: "orange" },
  ];
  const extraCourses = [
    { id: "c4", name: "宏观经济学", root_path: "/Courses/Macro", cover_image: null, created_at: now, updated_at: now, video_count: 12, sort_order: 3, color: "purple" },
    { id: "c5", name: "日语 N3 语法", root_path: "/Courses/JP", cover_image: null, created_at: now, updated_at: now, video_count: 48, sort_order: 4, color: "pink" },
    { id: "c6", name: "数据结构与算法", root_path: "/Courses/DSA", cover_image: null, created_at: now, updated_at: now, video_count: 40, sort_order: 5, color: "blue" },
  ];
  const titles = [
    "01 什么是机器学习", "02 线性回归与最小二乘", "03 梯度下降的直觉", "04 逻辑回归与分类",
    "05 过拟合、正则化与偏差方差", "06 神经网络入门", "07 反向传播推导", "08 卷积神经网络", "09 注意力机制与 Transformer",
  ];
  const statuses = ["done", "done", "done", "done", "done", "done", "processing", "done", "pending"];
  // __shot-huge：性能测量用的大课（tools/ui-shots/perf.mjs）——第一门课 400 讲、每讲 1500 句文稿。
  const huge = (() => {
    try {
      return localStorage.getItem("__shot-huge") === "1";
    } catch {
      return false;
    }
  })();
  if (huge) {
    for (let i = titles.length; i < 400; i += 1) titles.push(`${String(i + 1).padStart(3, "0")} 第 ${i + 1} 讲 专题复习`);
    for (let i = statuses.length; i < 400; i += 1) statuses.push("done");
  }
  const videos = titles.map((title, i) => ({
    id: `v${i + 1}`, course_id: "c1", title: `${title}.mp4`, source_type: "local", source_uri: null,
    file_path: `/Courses/ML/${title}.mp4`, duration_ms: (18 + i * 4) * 60_000 + 23_000, width: 1920, height: 1080,
    order_index: i, data_dir: "", processed_status: statuses[i], created_at: now, has_transcript: statuses[i] === "done",
  }));
  // 文件夹场景：第 1–4 讲在「第1章 基础」，5–7 讲在「第2章 神经网络」（其下再分一层），8、9 讲留在根目录。
  const folders = [
    { id: "f1", course_id: "c1", parent_id: null, name: "第1章 基础", color: "blue", order_index: 0, created_at: now, updated_at: now },
    { id: "f2", course_id: "c1", parent_id: null, name: "第2章 神经网络", color: "teal", order_index: 5, created_at: now, updated_at: now },
    { id: "f3", course_id: "c1", parent_id: "f2", name: "2.1 反向传播", color: null, order_index: 8, created_at: now, updated_at: now },
  ];
  const chapterOf = ["f1", "f1", "f1", "f1", "f2", "f2", "f3", null, null];
  videos.forEach((video, i) => (video.folder_id = chapterOf[i]));
  const deletedModels = new Set();
  const withFolders = () => {
    try {
      return localStorage.getItem("__shot-folders") === "1";
    } catch {
      return false;
    }
  };
  // 看片进度：前两集看完，第三集 42%，第五集 15%；上次看到第三集。
  const progress = { v1: 1, v2: 1, v3: 0.42, v5: 0.15 };
  try {
    localStorage.setItem("course-ai-theme", theme);
    for (const v of videos) {
      const dur = v.duration_ms / 1000;
      localStorage.setItem(`video-dur:${v.id}`, String(dur));
      if (progress[v.id]) localStorage.setItem(`video-pos:${v.id}`, String(dur * progress[v.id]));
    }
    localStorage.setItem("course-ai-last-video:c1", "v3");
    // 新手引导默认记为看过，免得气泡挡住其他截图；只有 tour 场景打开它。
    // 首次使用向导同理：只有 setup 场景让它出现。
    if (localStorage.getItem("__shot-setup") === "1") localStorage.removeItem("course-ai-setup-wizard-done");
    else localStorage.setItem("course-ai-setup-wizard-done", "1");
    if (localStorage.getItem("__shot-tours") === "1") localStorage.removeItem("course-ai-tours-seen");
    else localStorage.setItem("course-ai-tours-seen", JSON.stringify(["library", "course", "courseFeatures", "workbench"]));
  } catch {
    // 隐私模式等存储不可用：只是少了进度条，不影响截图。
  }

  let mcpOn = false;
  const mcpStatus = () => ({
    supported: true,
    enabled: mcpOn,
    running: mcpOn,
    url: mcpOn ? "http://127.0.0.1:47411/mcp" : null,
    token: mcpOn ? "3f9c1e7a52d84b06a1c9e2f4b7d05a8c6e1f3b9d2a7c4e8f0b5d1a6c3e9f2b7d" : null,
    tools: ["list_courses", "list_videos", "get_course_outline", "get_study_progress", "list_weak_concepts",
      "list_due_reviews", "search_content", "get_transcript_around", "get_video_material", "list_mistakes", "list_clips"],
    error: null,
  });
  const pencilNotes = [
    { id: "p1", quote: "负梯度", note: "梯度指向增长最快的方向，所以取负号往下走。", created_at: now },
    { id: "p2", quote: "在谷底两侧来回震荡", note: "步长越过谷底，在两侧来回跳；小结：步长要和坡度匹配。", created_at: now },
    { id: "p3", quote: "学习率衰减", note: "常见几种：step、cosine、warmup——第 5 讲会讲。", created_at: now },
  ];

  // —— 封面：每集画一张「课件首页」风格的渐变图（JPEG 字节，与后端返回一致）——
  const palette = [["#1e3a8a", "#3b82f6"], ["#312e81", "#8b5cf6"], ["#134e4a", "#14b8a6"], ["#7c2d12", "#f97316"], ["#1f2937", "#64748b"], ["#831843", "#ec4899"], ["#14532d", "#22c55e"], ["#0c4a6e", "#0ea5e9"], ["#422006", "#eab308"]];
  async function drawCover({ a, b, title, sub }) {
    const canvas = new OffscreenCanvas(640, 360);
    const g = canvas.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 640, 360);
    grad.addColorStop(0, a);
    grad.addColorStop(1, b);
    g.fillStyle = grad;
    g.fillRect(0, 0, 640, 360);
    g.fillStyle = "rgba(255,255,255,0.08)";
    for (let k = 0; k < 6; k++) {
      g.beginPath();
      g.arc(520 - k * 30, 80 + k * 40, 120 - k * 10, 0, Math.PI * 2);
      g.fill();
    }
    g.fillStyle = "rgba(255,255,255,0.92)";
    g.font = "600 34px -apple-system, 'PingFang SC', sans-serif";
    g.fillText(title, 40, 200);
    g.fillStyle = "rgba(255,255,255,0.6)";
    g.font = "20px -apple-system, 'PingFang SC', sans-serif";
    g.fillText(sub, 40, 240);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    return blob.arrayBuffer();
  }
  // 封面在 Worker 里画：真应用里截帧在后端，前端主线程只收字节。在页面主线程上画，每张 canvas
  // 要好几毫秒，而且就落在「打开课程」那次点击的任务里（离散事件的副作用同步跑），量出来的长任务
  // 有一截是替身自己的。Worker 起不来（没有 OffscreenCanvas 之类）就退回主线程画。
  let coverWorker;
  let coverJobId = 0;
  const coverJobs = new Map();
  function startCoverWorker() {
    if (coverWorker !== undefined) return coverWorker;
    try {
      const source = `const drawCover = ${drawCover.toString()};
        onmessage = async ({ data }) => {
          const buffer = await drawCover(data.job);
          postMessage({ id: data.id, buffer }, [buffer]);
        };`;
      coverWorker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
      coverWorker.onmessage = ({ data }) => {
        coverJobs.get(data.id)?.(data.buffer);
        coverJobs.delete(data.id);
      };
    } catch {
      coverWorker = null;
    }
    return coverWorker;
  }
  const coverCache = new Map();
  function cover(videoId) {
    const i = Math.max(0, Number(String(videoId).replace(/\D/g, "")) - 1) % titles.length;
    let pending = coverCache.get(i);
    if (!pending) {
      const [a, b] = palette[i % palette.length];
      const job = { a, b, title: titles[i].replace(/^\d+ /, ""), sub: `第 ${i + 1} 讲 · 机器学习导论` };
      const worker = startCoverWorker();
      pending = worker
        ? new Promise((resolve) => {
            const id = ++coverJobId;
            coverJobs.set(id, resolve);
            worker.postMessage({ id, job });
          })
        : drawCover(job);
      coverCache.set(i, pending);
    }
    // 每次给一份新的字节：调用方拿去建 Blob，不和缓存共用同一块内存。
    return pending.then((buffer) => new Uint8Array(buffer.slice(0)));
  }

  // —— 工作台资料 ——
  const lines = [
    "我们先回忆一下上节课的损失函数。",
    "梯度指向函数值增长最快的方向，所以要沿着负梯度走。",
    "学习率太大，参数会在谷底两侧来回震荡；太小，收敛又会非常慢。",
    "这就是为什么实践中常用学习率衰减。",
    "接下来看随机梯度下降：每次只用一个小批量估计梯度。",
  ];
  // 覆盖整集（第 3 集 26:23，每句 15 秒）：续播落在中后段时也有字幕可显示。
  const transcript = Array.from({ length: huge ? 1500 : 106 }, (_, k) => ({
    id: k, video_id: "v3", segment_idx: k, start_ms: k * 15_000, end_ms: k * 15_000 + 14_000, text: lines[k % lines.length],
  }));
  const chapters = [
    { id: 1, video_id: "v3", title: "回顾：损失函数的几何意义", summary: "把损失看成地形，参数是地形上的一点。", start_ms: 0, end_ms: 180_000, order_index: 0 },
    { id: 2, video_id: "v3", title: "梯度与最速下降方向", summary: "梯度的方向与大小各自代表什么。", start_ms: 180_000, end_ms: 420_000, order_index: 1 },
    { id: 3, video_id: "v3", title: "学习率：步子迈多大", summary: "震荡、发散与收敛过慢三种情形。", start_ms: 420_000, end_ms: 660_000, order_index: 2 },
    { id: 4, video_id: "v3", title: "随机与小批量梯度下降", summary: "用噪声换速度，以及为什么噪声有时是好事。", start_ms: 660_000, end_ms: 900_000, order_index: 3 },
  ];
  const summary = "## 本讲要点\n\n梯度下降把**最小化损失**变成一个反复迭代的过程：每一步沿负梯度方向移动一小段距离。\n\n- **梯度**：函数在当前点增长最快的方向\n- **学习率**：每一步走多远，过大震荡、过小缓慢\n- **小批量**：用部分样本估计梯度，换取速度与泛化\n\n> 直觉：蒙着眼下山，每一步都朝脚下最陡的方向迈一小步。";
  const slideInk = new Map(JSON.parse(sessionStorage.getItem("__shot-slide-ink") ?? "[]").map((ink) => [ink.id, ink]));
  window.__mockSlideInk = slideInk;
  const noteImages = new Map();
  // 长笔记：八个小节，第一节贴了一张截图（左上角夹回形针），用来看分页记号和侧边索引标签。
  // 「更多 → 代码」：一段长行、一段不能跑的 SQL、一段识别文字来的。
  const codeQuizSet = { type: "code", set_id: "s3", style: "code", set_at: now - 600_000 };
  const codeQuiz = [
    {
      ...codeQuizSet,
      stem: "老师的 `bubble(xs)` 是从小到大排的。改成从大到小，返回排好的列表：`bubble([2, 9, 4])` 应该是 `[9, 4, 2]`。",
      answer: "def bubble(xs):\n    xs = list(xs)\n    for i in range(len(xs)):\n        for j in range(len(xs) - 1 - i):\n            if xs[j] < xs[j + 1]:\n                xs[j], xs[j + 1] = xs[j + 1], xs[j]\n    return xs",
      explanation: "只有比较的方向变了：前一个比后一个小就交换。最容易漏的是先 `list(xs)` 抄一份，不改调用的人手里那个。",
      ref_ms: 430000,
      code: {
        lang: "python",
        starter: "def bubble(xs):\n    xs = list(xs)\n    for i in range(len(xs)):\n        for j in range(len(xs) - 1 - i):\n            if xs[j] > xs[j + 1]:\n                xs[j], xs[j + 1] = xs[j + 1], xs[j]\n    return xs",
        setup: "",
        tests: [
          { call: "bubble([2, 9, 4])", expect: "[9, 4, 2]" },
          { call: "bubble([])", expect: "[]" },
          { call: "bubble([5, 5])", expect: "[5, 5]" },
          { call: "bubble([1, 3])", expect: "[3, 1]" },
        ],
      },
    },
    {
      ...codeQuizSet,
      stem: "从 `student` 表查出有成绩的学生：`name` 和 `score` 两列，成绩从高到低排，一样的按 `name` 排。",
      answer: "SELECT name, score\nFROM student\nWHERE score IS NOT NULL\nORDER BY score DESC, name",
      explanation: "空值不能用 `= NULL` 比，要写 `IS NOT NULL`。",
      ref_ms: 610000,
      code: {
        lang: "sql",
        starter: "",
        setup: "CREATE TABLE student (id INT PRIMARY KEY, name VARCHAR(20), score DECIMAL(4, 1));\nINSERT INTO student VALUES\n  (1, '张三', 92.5),\n  (2, '李四', 78.0),\n  (3, '王小明', NULL);",
        tests: [],
      },
    },
  ];
  const lectureCode = [
    {
      id: "0-0", startMs: 0, endMs: 600_000, lang: "python", fromOcr: false,
      code: 'def gradient_descent(x, y, lr=0.1, steps=100):\n    w, b = 0.0, 0.0\n    for step in range(steps):\n        error = [w * xi + b - yi for xi, yi in zip(x, y)]  # 预测减真实\n        dw = 2 * sum(e * xi for e, xi in zip(error, x)) / len(x)\n        db = 2 * sum(error) / len(x)\n        w -= lr * dw\n        b -= lr * db\n    return w, b\n\nprint(gradient_descent([1, 2, 3], [2, 4, 6]))',
    },
    { id: "640000-0", startMs: 640_000, endMs: 700_000, lang: "javascript", fromOcr: false, code: "const lr = 0.1;\nlet w = 0;\nfor (let i = 0; i < 10; i++) {\n  w -= lr * (w - 3) * 2;\n}\nconsole.log(w.toFixed(3));" },
    { id: "1500000-0", startMs: 1_500_000, endMs: 1_560_000, lang: "sql", fromOcr: false, code: "CREATE TABLE training_log (\n  epoch INT PRIMARY KEY,\n  loss DECIMAL(6, 4)\n) ENGINE=InnoDB;" },
    { id: "1560000-0", startMs: 1_560_000, endMs: 1_620_000, lang: "sql", fromOcr: false, code: "SELECT epoch, loss\nFROM training_log\nWHERE loss < 0.1\nORDER BY epoch;" },
    { id: "2700000-0", startMs: 2_700_000, endMs: 2_760_000, lang: "python", fromOcr: true, code: "class SGD:\ndef step(self):\nfor p in self.params:\np.data -= self.lr * p.grad" },
  ];
  const codePackages = { numpy: "2.4.6", pandas: "3.0.2", matplotlib: "3.10.8" };
  const codeReady = () => (localStorage.getItem("__shot-code-python") ?? "").split(" ").filter(Boolean);
  /** 跑这段 Python 还差什么没下；和后端一样，都有了是 null。 */
  const codeMissing = (code) => {
    const python = codeReady().length === 0;
    const packages = Object.keys(codePackages).filter((name) => code.includes(`import ${name}`) && !codeReady().includes(name));
    return python || packages.length > 0 ? { python, packages, size: packages.length * 5_800_000 + (python ? 6_487_361 : 0) } : null;
  };
  /** 假装是 matplotlib 画的：白底、两条损失曲线。 */
  const plotImage = () => {
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [1160, 860];
    const g = canvas.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, 1160, 860);
    g.strokeStyle = g.fillStyle = "#000";
    g.lineWidth = 2;
    g.strokeRect(110, 70, 1010, 680);
    g.font = "28px sans-serif";
    g.textAlign = "center";
    g.fillText("学习率对损失的影响", 615, 48);
    g.fillText("迭代次数", 615, 830);
    for (const [color, rate] of [["#1f77b4", 0.06], ["#ff7f0e", 0.012]]) {
      g.strokeStyle = color;
      g.lineWidth = 5;
      g.beginPath();
      for (let x = 0; x <= 100; x += 1) g.lineTo(150 + x * 9.3, 720 - 600 * Math.exp(-rate * x));
      g.stroke();
    }
    return { dataBase64: canvas.toDataURL("image/png").split(",")[1], width: 1160, height: 860 };
  };
  const notePlot = [
    "# 梯度下降",
    "",
    "把两种学习率的损失画在一张图上：",
    "",
    "```python",
    "import numpy as np",
    "import pandas as pd",
    "import matplotlib.pyplot as plt",
    "",
    "rates = np.array([0.1, 0.01])",
    "print(rates)",
    "for lr in rates:",
    "    plt.plot(train(lr))",
    'plt.title("学习率对损失的影响")',
    "plt.show()",
    "pd.DataFrame(results)",
    "```",
    "",
    "大的那条先到底，再大就发散了。",
  ].join("\n");
  const noteCode = [
    "# 梯度下降",
    "",
    "学习率太大时参数会来回跳，跑一遍就看得见：",
    "",
    "```python",
    "def step(w, lr):",
    "    return w - lr * 2 * (w - 3)",
    "",
    "w = 0",
    "for i in range(5):",
    "    w = step(w, 1.2)",
    "    print(i + 1, round(w, 3))",
    "```",
    "",
    "步子小一点就稳了。[03:00] 输入也能读：",
    "",
    "```python",
    "name = input(\"你的名字：\")",
    "age = int(input(\"几岁：\"))",
    "print(f\"{name}，明年 {age + 1} 岁\")",
    "```",
    "",
    "空列表求平均会出错：",
    "",
    "```python",
    "def mean(xs):",
    "    return sum(xs) / len(xs) + 0.0",
    "",
    "print(\"开始\")",
    "mean([])",
    "```",
    "",
    "写错停止条件就跑不完：",
    "",
    "```js",
    "let n = 1;",
    "while (n !== 0) {",
    "  if (n < 10) console.log(\"n =\", n);",
    "  n *= 2;",
    "}",
    "```",
    "",
    "成绩查出来是一张表：",
    "",
    "```sql",
    "SELECT * FROM student ORDER BY id;",
    "SELECT avg(score) AS 平均分 FROM student;",
    "```",
    "",
    "关键词写错了：",
    "",
    "```sql",
    "SELECT name",
    "FORM course;",
    "```",
  ].join("\n");
  const longNotes = [
    "# 梯度下降笔记",
    ...["一、核心思想", "二、学习率", "三、小批量", "四、动量", "五、Adam", "六、正则化", "七、早停", "八、总结"].map(
      (title, i) =>
        `## ${title}\n\n` +
        (i === 0 ? "![课上截图](note-image:frame1)\n\n" : "") +
        "沿**负梯度**方向迭代更新参数，直到损失不再明显下降。每一步走多远由学习率决定。[00:15]\n\n" +
        "- 太大：在谷底两侧来回震荡，甚至发散 [06:30]\n- 太小：收敛很慢\n- 实践：常用**学习率衰减** [09:45]\n\n" +
        "> 一句话：蒙着眼下山，每一步朝最陡处迈一小步。",
    ),
  ].join("\n\n");
  const notes = "# 梯度下降笔记\n\n## 核心思想\n\n沿**负梯度**方向迭代更新参数，==直到损失不再明显下降==。[02:15]\n\n## 学习率\n\n- 太大：在谷底两侧来回震荡，甚至发散 [06:30]\n- 太小：<mark data-color=\"blue\">收敛很慢</mark>\n- 实践：常用**学习率衰减** [09:45]\n\n> 一句话：蒙着眼下山，每一步朝最陡处迈一小步。";

  // —— 文字教材（__shot-textbook）：课程末尾多一讲 PDF 教材「第一章 随机事件」（p.1–p.4）。
  // __shot-textbook=epub 时换成一讲 EPUB 电子书「第一章 快速排序」（带代码块），只有文字版。
  // 原文件由场景用 page.route 供给 /__shot/textbook.pdf；__shot-textbook-nofile 时本机没有原文件（只看文字）。
  const textbookOn = () => {
    try {
      return ["1", "epub"].includes(localStorage.getItem("__shot-textbook"));
    } catch {
      return false;
    }
  };
  const epubOn = localStorage.getItem("__shot-textbook") === "epub";
  const DOC_BASE = 1_000_000_000_000;
  const docMs = (page, offset = 0) => DOC_BASE + (page - 1) * 60_000 + offset;
  const textbookVideo = () => {
    const noFile = localStorage.getItem("__shot-textbook-nofile") === "1";
    return {
      id: "b1", course_id: "c1", title: epubOn ? "第一章 快速排序" : "第一章 随机事件", source_type: "local",
      source_uri: epubOn ? "document:epub:1-2:算法讲义.epub" : "document:pdf:1-4:概率论讲义.pdf",
      file_path: epubOn ? "/books/算法讲义.epub" : noFile ? "" : "/books/概率论讲义.pdf",
      duration_ms: null, width: null, height: null, order_index: 9, data_dir: "", processed_status: "done",
      created_at: now, has_transcript: true, folder_id: null,
    };
  };
  const epubParagraphs = [
    [1, "## 第一章 快速排序"],
    [1, "快速排序用的是分而治之：选一个基准，把比它小的放左边、比它大的放右边，再分别排好左右两边。"],
    [1, "## 1.1 基准条件"],
    [1, "空数组和只有一个元素的数组不用排，直接返回。递归一定要先写清楚什么时候停下来。"],
    [1, "```\ndef quicksort(items):\n    if len(items) < 2:\n        return items\n    pivot = items[0]\n    smaller = [x for x in items[1:] if x <= pivot]\n    larger = [x for x in items[1:] if x > pivot]\n    return quicksort(smaller) + [pivot] + quicksort(larger)\n```"],
    [2, "## 1.2 要多久"],
    [2, "每一层都要看一遍全部元素，一共 $O(n)$；基准选得好时有 $\\log n$ 层，所以平均用时是："],
    [2, "$$T(n)=n\\log_{2}n$$"],
    [2, "【图】一棵二叉树：每往下一层，数组平均分成两半，共 $\\log n$ 层。"],
    [2, "• 最好和平均情况：每次都差不多对半分"],
    [2, "• 最坏情况：数组本来就排好了，又总拿第一个当基准"],
  ];
  // 导入电子书：读出来的整本（封面、版权页不默认勾；最后一章带图）。
  const epubText = "快速排序先选一个基准，把比它小的放左边、比它大的放右边，再分别排好左右两边。".repeat(12);
  const epubDraft = {
    kind: "epub",
    title: "算法讲义",
    estimated_pages: true,
    pages: Array.from({ length: 46 }, (_, i) => ({
      number: i + 1,
      blocks: [{ text: epubText }, ...([9, 14, 27, 33, 41].includes(i) ? [{ text: "【图】", figure: `OEBPS/Images/${i}.png` }] : [])],
    })),
    outline: [
      { title: "版权信息", level: 1, page: 1 },
      { title: "前言", level: 1, page: 2 },
      { title: "第一章 快速排序", level: 1, page: 4 },
      { title: "1.1 基准条件", level: 2, page: 4 },
      { title: "1.2 要多久", level: 2, page: 9 },
      { title: "第二章 散列表", level: 1, page: 15 },
      { title: "第三章 广度优先搜索", level: 1, page: 26 },
      { title: "第四章 动态规划", level: 1, page: 36 },
    ],
  };
  const textbookParagraphs = epubOn ? epubParagraphs : [
    [1, "## 第一章 随机事件"],
    [1, "概率论研究的是随机现象的统计规律。我们先从随机试验说起：在相同条件下可以重复进行、每次结果事先不能确定、但所有可能结果事先已知的试验，叫做随机试验。"],
    [1, "## 1.1 样本空间"],
    [1, "随机试验所有可能结果组成的集合称为样本空间，记作 Ω。样本空间中的元素称为样本点。例如掷一枚硬币，样本空间就是 {正面, 反面}。"],
    [2, "样本空间可以是有限集，也可以是无限集。记录某地一天的最高气温，样本空间是一个区间；记录一部电话一天接到的呼叫次数，样本空间是全体非负整数。"],
    [2, "## 1.2 随机事件"],
    [2, "样本空间的子集称为随机事件，简称事件。在一次试验中，当且仅当事件包含的某个样本点出现时，称这个事件发生。"],
    [3, "事件之间有包含、相等、和、积、差、互斥与对立等关系，它们和集合的运算一一对应。把事件看成集合，用文氏图来想，常常一目了然。"],
    // 看过图的页：图写成「【图】说明」，公式写成 LaTeX。
    [3, "【图】矩形 Ω 里画着两个相交的圆 A、B，阴影是两圆重叠的部分，表示积事件 $A\\cap B$。"],
    [3, "## 1.3 频率与概率"],
    [3, "在相同条件下重复 $n$ 次试验，事件 $A$ 发生的次数 $n_A$ 与 $n$ 之比 $f_n(A)=\\frac{n_A}{n}$ 称为事件 $A$ 发生的频率。当 $n$ 增大时，频率会稳定在某个常数附近。"],
    [4, "概率的公理化定义：对每个事件 A 赋予一个实数 P(A)，满足非负性、规范性和可列可加性，就称 P(A) 为事件 A 的概率。"],
    [4, "$$P\\Big(\\bigcup_{i=1}^{\\infty}A_i\\Big)=\\sum_{i=1}^{\\infty}P(A_i)$$"],
  ];
  // 同一页里的段落按先后排开（每段占页内一小格）。
  const textbookTranscript = textbookParagraphs.map(([page, text], k) => {
    const offset = textbookParagraphs.slice(0, k).filter(([p]) => p === page).length * 8_000;
    return { id: 10_000 + k, video_id: "b1", segment_idx: k, start_ms: docMs(page, offset), end_ms: docMs(page, offset + 7_000), text };
  });
  const textbookSummary = epubOn ? "## 本讲要点\n\n分而治之：选一个基准，分成两边，各自再排。[p.1]\n\n- **基准条件**：少于两个元素就直接返回 [p.1]\n- **用时**：平均 $n\\log n$，基准选得差会退到 $n^2$ [p.2]" : "## 本讲要点\n\n随机现象有统计规律：先把**所有可能结果**收成样本空间，事件就是它的子集。[p.1]\n\n- **样本空间**：可以有限，也可以无限 [p.2]\n- **事件的运算**：和集合的运算一一对应，画文氏图 [p.3]\n- **概率**：频率稳定在的那个数；公理化定义要求非负、规范、可列可加 [p.4]";
  const textbookChapters = epubOn ? [
    { id: 101, video_id: "b1", title: "基准条件", summary: "选基准、分两边，什么时候停下来。", start_ms: docMs(1), end_ms: docMs(2), order_index: 0 },
    { id: 102, video_id: "b1", title: "要多久", summary: "平均和最坏情况各要多久。", start_ms: docMs(2), end_ms: docMs(3), order_index: 1 },
  ] : [
    { id: 101, video_id: "b1", title: "样本空间", summary: "随机试验所有可能结果组成的集合。", start_ms: docMs(1), end_ms: docMs(2, 30_000), order_index: 0 },
    { id: 102, video_id: "b1", title: "随机事件", summary: "样本空间的子集，以及事件之间的关系。", start_ms: docMs(2, 30_000), end_ms: docMs(3, 30_000), order_index: 1 },
    { id: 103, video_id: "b1", title: "频率与概率", summary: "频率的稳定性与概率的公理化定义。", start_ms: docMs(3, 30_000), end_ms: docMs(5), order_index: 2 },
  ];
  const textbookNotes = "# 第一章 随机事件\n\n## 样本空间\n\n随机试验所有可能结果组成的集合，记作 **Ω**。[p.1]\n\n- 有限：掷硬币 {正面, 反面}\n- 无限：一天的最高气温、呼叫次数 [p.2]\n\n## 事件的关系\n\n事件就是 Ω 的子集，事件的运算就是集合的运算，画文氏图最快。[p.3]\n\n## 概率\n\n频率随 n 增大而稳定；公理化定义要求**非负、规范、可列可加**。[p.3–p.4]";

  // —— 课程知识 ——
  const occ = (vid, title, min, excerpt) => ({ video_id: vid, video_title: title, start_ms: min * 60_000, end_ms: min * 60_000 + 40_000, excerpt });
  // 复习资料：整门课笔记按知识逻辑重排的分章内容（出处 [N017 12:30] 渲染成可点的标签）。
  const src = (video_id, video_title, start_ms) => ({ video_id, video_title, start_ms });
  const reviewBook = {
    title: "机器学习导论 · 期末复习",
    generated_at: now - DAY,
    outline_stale: false,
    videos_with_notes: 6,
    videos_without_notes: ["08 注意力机制", "09 课程总结"],
    appendix: {
      overview: "这门课围绕一件事：给定数据，怎么找到让损失最小的参数。前半讲怎么找（梯度下降、反向传播），后半讲找到的参数在新数据上还管不管用（过拟合、正则化）。",
      usage_guide: [
        { name: "第一轮", goal: "按章读一遍正文，公式自己推一遍，不会的回看原片。", duration: "3 天" },
        { name: "第二轮", goal: "只看公式速查和术语表，合上资料复述每章的主线。", duration: "1 天" },
        { name: "第三轮", goal: "做错题和闪卡，把还没赢回来的错题清掉。", duration: "半天" },
      ],
      formula_sheet: [
        { name: "梯度下降更新式", latex: "w_{t+1}=w_t-\\eta\\,\\nabla L(w_t)", scene: "每一步沿负梯度方向挪一小步。", chapter: "梯度下降：让损失一步步变小" },
        { name: "L2 正则化的损失", latex: "L_{reg}(w)=L(w)+\\frac{\\lambda}{2}\\lVert w\\rVert^2", scene: "权重太大时加罚，压住过拟合。", chapter: "过拟合与正则化" },
      ],
      glossary: [
        { term: "学习率", definition: "每一步迈多大；太大会来回震荡，太小收敛很慢。", chapter: "梯度下降：让损失一步步变小" },
        { term: "小批量", definition: "每步只用一部分样本估计梯度，换来速度和泛化。", chapter: "梯度下降：让损失一步步变小" },
        { term: "偏差与方差", definition: "偏差是模型太简单学不会，方差是模型太敏感记住了噪声。", chapter: "过拟合与正则化" },
      ],
      flash_cards: [
        { front: "学习率 1.2 时，在 L(w)=(w−3)² 上会怎样？", back: "每步都越过谷底，离 3 越来越远，发散。", chapter: "梯度下降：让损失一步步变小" },
        { front: "验证集损失开始上升说明什么？", back: "开始过拟合，该停下来或加强正则化。", chapter: "过拟合与正则化" },
        { front: "L1 和 L2 正则化的效果有什么不同？", back: "L1 会把一部分权重压成 0，L2 只是整体变小。", chapter: "过拟合与正则化" },
      ],
    },
    chapters: [
      {
        idx: 0, title: "梯度下降：让损失一步步变小", intro: "从损失函数的几何意义出发，弄清梯度下降每一步在做什么、步子该迈多大。",
        sources: { N003: src("v3", "03 梯度下降的直觉", 180_000), N004: src("v3", "03 梯度下降的直觉", 420_000), N005: src("v3", "03 梯度下降的直觉", 660_000), N019: src("v7", "07 反向传播推导", 120_000) },
        content_md: [
          "## 学习目标",
          "- 能用「下山」解释梯度下降的更新方向 [N003 03:12]",
          "- 能判断学习率过大、过小时损失曲线的样子 [N004 07:40]",
          "- 能说清批量、随机、小批量三种梯度下降的取舍 [N005 11:05]",
          "",
          "## 梯度与更新规则",
          "**定义**：梯度指向函数值增长最快的方向，所以参数沿**负梯度**更新：\\(\\theta \\leftarrow \\theta - \\eta \\nabla L(\\theta)\\) [N003 03:12]",
          "",
          "- 梯度的**方向**决定往哪走，**大小**说明这里有多陡 [N003 04:30]",
          "- 反向传播不是新的优化方法，只是高效地算出这个梯度 [N019 02:10]",
          "",
          "## 学习率：步子迈多大",
          "- 太大：在谷底两侧来回**震荡**，甚至发散 [N004 07:40]",
          "- 太小：收敛极慢，训练几轮几乎不动 [N004 08:15]",
          "- 实践中先用较大学习率、后期逐步衰减 [N004 09:02]",
          "",
          "## 易混辨析",
          "| 概念 | 区别 | 怎么判 |",
          "| --- | --- | --- |",
          "| 批量梯度下降 | 每步用全部样本 | 曲线平滑但每步很慢 |",
          "| 随机梯度下降 | 每步一个样本 | 曲线抖动大，跳出局部极小 [N005 12:20] |",
          "",
          "## 本章速查",
          "| 考点 | 怎么判 | 怎么答 |",
          "| --- | --- | --- |",
          "| 更新方向 | 问「往哪走」 | 沿负梯度 [N003 03:12] |",
          "| 学习率过大 | 损失上下跳 | 震荡或发散，调小学习率 [N004 07:40] |",
        ].join("\n"),
        error: null, stale: false, generated_at: now - DAY,
      },
      {
        idx: 1, title: "过拟合与正则化", intro: "模型越复杂越容易记住噪声，正则化给参数加惩罚把它拉回来。",
        sources: { N011: src("v5", "05 过拟合、正则化与偏差方差", 90_000), N012: src("v5", "05 过拟合、正则化与偏差方差", 360_000) },
        content_md: [
          "## 学习目标",
          "- 能区分欠拟合与过拟合 [N011 01:30]",
          "- 能说清 L1 与 L2 正则的效果差异 [N012 06:00]",
          "",
          "## 偏差与方差",
          "模型越复杂，**偏差越小，方差越大**；目标是在两者之间找平衡点 [N011 02:45]",
        ].join("\n"),
        error: null, stale: true, generated_at: now - DAY,
      },
      {
        idx: 2, title: "神经网络与反向传播", intro: "",
        sources: {}, content_md: null,
        error: "模型输出达到单次输出上限被截断，结果不完整。可在 设置 → 大模型 → 高级 里调大「单次输出上限」。",
        stale: false, generated_at: null,
      },
    ],
  };

  const knowledge = {
    overview: "这门课从**线性模型**出发，经由**梯度下降**这一贯穿全课的优化手段，走到**神经网络**与**注意力机制**。前半程打地基，后半程看这些地基如何被组合成现代深度学习。",
    generated_at: now - 2 * DAY, covered_videos: 6, total_videos: 9, stale: false,
    groups: [
      { title: "优化基础", summary: "如何让损失函数变小。", concepts: [
        { id: "k1", name: "梯度下降", summary: "沿负梯度方向迭代更新参数。", explanation: "把损失看成地形，梯度告诉你哪边最陡；每一步朝下坡走一小段。", aliases: ["GD", "最速下降法"], occurrences: [occ("v3", "03 梯度下降的直觉.mp4", 3, "梯度指向函数值增长最快的方向，所以要沿着负梯度走。"), occ("v7", "07 反向传播推导.mp4", 12, "反向传播只是高效地算出了这个梯度。")] },
        { id: "k2", name: "学习率衰减", summary: "训练后期逐步减小步长。", explanation: null, occurrences: [occ("v3", "03 梯度下降的直觉.mp4", 8, "这就是为什么实践中常用学习率衰减。")] },
      ] },
      { title: "模型与泛化", summary: "模型复杂度与泛化能力的取舍。", concepts: [
        { id: "k3", name: "偏差-方差权衡", summary: "欠拟合与过拟合的两端。", explanation: null, occurrences: [occ("v5", "05 过拟合、正则化与偏差方差.mp4", 6, "模型越复杂，偏差越小，但方差会变大。")] },
        { id: "k4", name: "正则化", summary: "给参数加惩罚以抑制过拟合。", explanation: null, occurrences: [occ("v5", "05 过拟合、正则化与偏差方差.mp4", 15, "L2 正则让权重倾向于变小。")] },
      ] },
    ],
    // 学习先后：学习率衰减要先懂梯度下降（它还有一道错题没赢回来），正则化要先懂偏差-方差。
    route: { ranked_at: now - 2 * DAY, edges: [["k2", "k1"], ["k4", "k3"]], order: ["k1", "k3", "k2", "k4"] },
  };
  // 考纲对照：两章十条，掌握、学过、没学、讲到过、课里没讲都有。
  const syllabusItems = [
    ["优化方法", "理解梯度的概念，掌握梯度下降法的迭代公式", "understand", ["k1"]],
    ["优化方法", "掌握学习率的选取与学习率衰减", "master", ["k2"]],
    ["优化方法", "了解随机梯度下降与小批量梯度下降的区别", "know", ["k1"], "partial"],
    ["优化方法", "会用牛顿法求无约束优化问题的极值点", "apply", []],
    ["优化方法", "了解动量法的思想", "know", [], "mentioned"],
    ["模型与泛化", "偏差与方差的权衡", "understand", ["k3"]],
    ["模型与泛化", "掌握 L1、L2 正则化，会解释它们对权重的影响", "master", ["k4"]],
    ["模型与泛化", "理解交叉验证的作用，会用 k 折交叉验证选择超参数，并能说明为什么测试集不能参与选择", "understand", []],
    ["模型与泛化", "了解早停法", "know", [], "mentioned"],
  ].map(([section, text, level, concepts, extra], index) => ({ id: `s${index + 1}`, section, text, level, concepts, extra }));
  // 考两门课的那场（localStorage 里 `__shot-two-courses`）：线性代数的几条，知识点在 c2。
  const twoCourses = () => localStorage.getItem("__shot-two-courses") === "1";
  const algebra = [
    { id: "la1", name: "行列式", aliases: ["determinant"], summary: null, explanation: null, occurrences: [] },
    { id: "la2", name: "特征值与特征向量", aliases: [], summary: null, explanation: null, occurrences: [] },
    { id: "la3", name: "梯度下降", aliases: [], summary: null, explanation: null, occurrences: [] },
  ];
  const algebraItems = [
    ["线性代数", "掌握行列式的几何意义和计算", "master", ["la1"]],
    ["线性代数", "理解特征值与特征向量，会求二阶矩阵的特征值", "understand", ["la2"], "partial"],
    ["线性代数", "了解奇异值分解", "know", [], "mentioned"],
  ].map(([section, text, level, concepts, extra], index) => ({ id: `t${index + 1}`, section, text, level, concepts, extra }));
  const itemsOfExam = () => (twoCourses() ? [...syllabusItems, ...algebraItems] : syllabusItems);
  // 自己改过的对应（条目 id → { concepts, partial }），只在这次打开的页面里记着。
  const syllabusByHand = new Map();
  const syllabusStage = () => localStorage.getItem("__shot-syllabus") ?? "mapped";
  const syllabusView = () => {
    const mapped = syllabusStage() === "mapped";
    const names = new Map(knowledge.groups.flatMap((group) => group.concepts.map((concept) => [concept.id, concept.name])));
    return {
      exam_plan_id: "e1",
      courses: [
        { id: "c1", name: courses[0].name, concepts: names.size },
        ...(twoCourses() ? [{ id: "c2", name: courses[1].name, concepts: algebra.length }] : []),
      ],
      source_text: itemsOfExam().map((item) => item.text).join("\n"),
      items: itemsOfExam().map((item) => ({
        ...item,
        ...(syllabusByHand.has(item.id) ? { concepts: syllabusByHand.get(item.id).concepts, extra: syllabusByHand.get(item.id).partial ? "partial" : undefined } : {}),
      })).map(({ id, section, text, level, concepts, extra }) => ({
        id, section, text, level,
        manual: syllabusByHand.has(id),
        level_in_text: /^(理解|掌握|了解|会用)/.test(text),
        topic: text.replace(/^(理解|掌握|了解|会用)/, "").replace(/，.*$/, ""),
        state: !mapped ? "pending" : concepts.length ? "concepts" : extra === "mentioned" ? "mentioned" : "gap",
        partial: extra === "partial",
        concepts: mapped
          ? concepts.map((concept) => ({
              id: concept,
              course_id: names.has(concept) ? "c1" : "c2",
              name: names.get(concept) ?? algebra.find((one) => one.id === concept)?.name,
              twins: concept === "k1" && twoCourses() ? [{ id: "la3", course_id: "c2" }] : [],
            }))
          : [],
        hits: mapped && extra === "mentioned"
          ? id.startsWith("t")
            ? [{ course_id: "c2", video_id: "la-v4", video_title: "14 特征向量与特征值.mp4", start_ms: 655_000 }]
            : [{ course_id: "c1", video_id: "v3", video_title: "03 梯度下降的直觉.mp4", start_ms: 512_000 }, { course_id: "c1", video_id: "v7", video_title: "07 反向传播推导.mp4", start_ms: 1_284_000 }]
          : [],
      })),
      mapped_at: mapped ? now - DAY : null,
      to_map: mapped ? 0 : itemsOfExam().length,
      running: false,
    };
  };
  const preview = [60_000, 6 * 3_600_000, 2 * DAY, 5 * DAY];
  const dueCards = [
    { id: "d1", video_id: "v3", course_id: "c1", front: "学习率过大时，梯度下降会出现什么现象？", back: "参数会在谷底两侧来回**震荡**，甚至发散，损失不降反升。", source_ms: 30_000, question_type: null, options: null, correct_options: null, preview_ms: preview },
    { id: "d2", video_id: "v5", course_id: "c1", front: "偏差-方差权衡中，模型复杂度上升会怎样？", back: "偏差下降、方差上升。", source_ms: 360_000, question_type: null, options: null, correct_options: null, preview_ms: preview },
  ];

  // —— 学习统计：确定性的节奏（工作日多、周末少、偶有断档），今天学了 34 分钟 ——
  const daily = [];
  for (let i = 200; i >= 0; i--) {
    const ts = now - i * DAY;
    const weekday = new Date(ts).getDay();
    const r = Math.abs((Math.sin(i * 12.9898) * 43758.5453) % 1);
    if (i > 0 && r < (weekday === 0 || weekday === 6 ? 0.55 : 0.25)) continue;
    const minutes = i === 0 ? 34 : Math.round(10 + r * 80);
    daily.push({ day: dayKey(ts), watched_ms: minutes * 60_000, reviews: Math.round(r * 30), good_reviews: Math.round(r * 22) });
  }

  // —— 播放源：按时长生成一段静音 WAV（blob URL）。没有 ffmpeg 也能让 <video> 拿到真实
  // 时长与进度，进度条、弹幕热度曲线、双语字幕都能按正常播放态渲染。——
  const mediaUrls = new Map();
  function silentWav(seconds) {
    const rate = 3000;
    // 大课靠后几讲长达十几小时：按全长生成要几百 MB、打开一下就卡几百毫秒，量的是 mock 自己。
    // 截到 30 分钟；进度条和播放步骤都在这之内。
    const samples = Math.round(Math.min(seconds, 30 * 60) * rate);
    const bytes = new Uint8Array(44 + samples);
    const view = new DataView(bytes.buffer);
    const ascii = (offset, text) => [...text].forEach((ch, k) => view.setUint8(offset + k, ch.charCodeAt(0)));
    ascii(0, "RIFF"); view.setUint32(4, 36 + samples, true); ascii(8, "WAVE");
    ascii(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
    ascii(36, "data"); view.setUint32(40, samples, true);
    bytes.fill(128, 44); // 8-bit PCM 的静音是 128
    return URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
  }
  function mediaUrl(videoId) {
    if (!mediaUrls.has(videoId)) {
      const video = videos.find((v) => v.id === videoId);
      mediaUrls.set(videoId, silentWav((video?.duration_ms ?? 600_000) / 1000));
    }
    return mediaUrls.get(videoId);
  }

  // —— 弹幕：三个讨论高峰（讲到学习率、震荡演示、小批量），其余零星 ——
  const danmakuTexts = ["原来如此", "这里讲得好清楚", "学习率太大就震荡了", "前方高能", "mark 一下", "老师的比喻绝了", "终于懂了梯度"];
  const danmaku = [];
  for (let k = 0; k < 420; k++) {
    const r = Math.abs((Math.sin(k * 78.233) * 43758.5453) % 1);
    const peak = [190_000, 470_000, 700_000][k % 3];
    const start = k % 4 === 0 ? Math.round(r * 1_500_000) : Math.round(peak + (r - 0.5) * 90_000);
    danmaku.push({ mode: k % 11 === 0 ? "top" : "scroll", start_ms: start, text: danmakuTexts[k % danmakuTexts.length], color: k % 9 === 0 ? "#fde047" : null, font_size: null });
  }

  const translationsEn = [
    "Let's first recall last lecture's loss function.",
    "The gradient points where the function grows fastest, so we move along the negative gradient.",
    "Too large a learning rate makes parameters oscillate across the valley; too small and convergence crawls.",
    "That is why learning-rate decay is common in practice.",
    "Next, stochastic gradient descent: estimate the gradient from a mini-batch each step.",
  ];
  const mindmap = "# 梯度下降\n## 核心思想\n### 沿负梯度迭代 [03:00]\n### 损失越来越小 [04:20]\n## 学习率\n### 过大：震荡、发散 [07:10]\n### 过小：收敛慢 [08:05]\n### 衰减策略 [09:30]\n## 变体\n### 随机梯度下降 [11:00]\n### 小批量 [12:15]\n### 动量 [14:40]";
  window.__shareImages = [];
  const SYNC_DOWN = "同步连接失败：连不上服务器";
  const syncState = {
    running: false,
    lastSuccessAt: now - 4 * 60_000,
    lastError: localStorage.getItem("__shot-sync") === "fail" ? SYNC_DOWN : null,
    lastReport: null,
  };

  const diagnosticsReport = `CoursePilot 诊断信息
2026-12-31 09:41 +08:00
课程、视频和文件的名字，文件位置，自己的服务器地址，账号和 Key 都已去掉。

## 应用
版本 0.7.0 · 资料库版本 89
系统 macOS 15.2 · aarch64
内存 16 GB
界面 zh-CN · light · 1280×820 @2x
网页引擎 20620.1.16
资料 6 门课，214 讲（在线看 38，教材 9）· 资料库 312 MB

## 设置
语音识别 local · 识别模型 qwen3-asr-0.6b · 导入后立刻处理 true
大模型 Openai · api.deepseek.com · deepseek-chat · 有 Key
代理 System
附带的程序 ffmpeg 有 · yt-dlp 有 · llama-server 有 · tesseract 没找到

## 没处理成的
12-31 09:32 notes · local 47 分钟 · AI 接口出错（HTTP 429）：rate limit reached, retry after 20s
12-30 21:08 asr · local 92 分钟 · 识别进程意外退出（signal 9）

## 没下成的
www.bilibili.com · ERROR: [BiliBili] ‹编号›: HTTP Error 412: Precondition Failed

## 同步
网盘 dav.jianguoyun.com · 上次成功 12-31 09:20
等着发 3 条，冲突 0 条

## 日志（6 条）
12-31 09:18:02 信息 启动 0.7.0
12-31 09:20:41 警告 sync: 第 1 次没连上，30 秒后再试：operation timed out
12-31 09:31:55 信息 llm: notes 开始 · deepseek-chat
12-31 09:32:16 错误 llm: HTTP 429 rate limit reached, retry after 20s
12-31 09:32:16 错误 pipeline: notes 没成 · ‹视频›
12-31 09:33:07 错误 界面 notes: TypeError: undefined is not an object (evaluating 'e.pos')`;

  const handlers = {
    // 新版本提示（__shot-update：ready 能直接装 | notReady 更新包还没传好 | failed 网络不通）。
    cmd_check_update: () =>
      localStorage.getItem("__shot-update")
        ? {
            current: "0.4.1",
            latest: "0.5.0",
            newer: true,
            url: "https://github.com/wansui976/CoursePilot/releases/latest",
          }
        : null,
    cmd_updater_check: () => {
      const state = localStorage.getItem("__shot-update");
      if (state === "failed") throw "检查更新失败：network: error sending request";
      return state === "ready" ? { version: "0.5.0", current: "0.4.1" } : null;
    },
    cmd_get_danmaku: () => danmaku,
    cmd_get_translations: ({ lang }) =>
      lang === "en" ? transcript.map((row) => ({ segment_idx: row.segment_idx, text: translationsEn[row.segment_idx % translationsEn.length] })) : [],
    cmd_list_subscriptions: ({ courseId }) =>
      courseId === "c1"
        ? [
            { id: "s1", course_id: "c1", url: "https://space.bilibili.com/123/channel/collectiondetail?sid=1", title: "吴恩达机器学习 2024 合集", auto_process: true, subtitle_only: true, last_checked_at: now - 2 * 3_600_000, last_error: null, created_at: now - 20 * DAY },
            { id: "s2", course_id: "c1", url: "https://www.youtube.com/playlist?list=PL-demo", title: "Stanford CS229 Lectures", auto_process: false, subtitle_only: false, last_checked_at: now - 26 * 3_600_000, last_error: "网络超时，下次检查时重试", created_at: now - 5 * DAY },
          ]
        : [],
    cmd_check_subscription: () => 2,
    cmd_save_share_image: ({ fileName, pngBase64 }) => {
      window.__shareImages.push({ fileName, pngBase64 });
      return `/Users/demo/Desktop/${fileName}.png`;
    },
    // 手机上后端只列 sherpa 模型；__shot-lowmem 时 Qwen3-ASR 标成「内存不够」。
    // 本地识别只有 SenseVoice / Qwen3-ASR（Whisper 已不再支持）。删掉的模型在这一会话里记成未安装。
    cmd_list_whisper_models: () => {
      const lowMem = localStorage.getItem("__shot-lowmem") === "1";
      return [
        [{ id: "sensevoice", display_name: "SenseVoice（中文推荐 · 快）", size_bytes: 240_000_000, url: "", fits_memory: true }, !deletedModels.has("sensevoice")],
        [{ id: "qwen3-asr", display_name: "Qwen3-ASR 0.6B（更准 · 支持 GPU 加速）", size_bytes: 1_020_000_000, url: "", fits_memory: !lowMem }, !lowMem && !deletedModels.has("qwen3-asr")],
      ];
    },
    cmd_delete_asr_model: ({ id }) => {
      deletedModels.add(id);
    },
    cmd_get_models_dir: () => ({
      path: "/Users/demo/Library/Application Support/dev.courseai.app",
      is_default: true,
      default_path: "/Users/demo/Library/Application Support/dev.courseai.app",
      size_bytes: (deletedModels.has("sensevoice") ? 0 : 240_000_000) + (deletedModels.has("qwen3-asr") ? 0 : 1_020_000_000),
      legacy_bytes: 0,
    }),
    // 「导入整个文件夹」选中的是 B 站客户端的缓存目录。
    cmd_scan_folder: () => [
      ...[
        "P1 绪论：什么是机器学习", "P2 线性回归与最小二乘", "P3 梯度下降的直觉", "P4 逻辑回归与分类",
        "P5 正则化与偏差方差", "P6 神经网络入门",
      ].map((name, i) => ({ path: `/Users/demo/Movies/bilibili/${3_000_001 + i}`, name: `吴恩达机器学习 ${name}`, bilibili_cache: true })),
      { path: "/Users/demo/Movies/bilibili/课堂录屏 第7周.mp4", name: "课堂录屏 第7周.mp4" },
    ],
    // 助手：回放一条完整回答。__shot-guided 时回一段引导模式的回答（带结构块）。
    // —— 助手技能：设 __shot-skills 时预置两个，增删改存在 localStorage 里 ——
    // 助手记忆：五条（助手提议后点了确认的、用户自己写的、只用在一门课上的、写了到哪天为止的、已经过期的）。
    cmd_assistant_memories: () => ({
      enabled: localStorage.getItem("__shot-memory-off") !== "1",
      memories: readShotMemories(),
      max: 40,
    }),
    cmd_save_assistant_memory: ({ id, content, origin, courseId, expiresOn }) => {
      const list = readShotMemories();
      const courseName = courses.concat(extraCourses).find((course) => course.id === courseId)?.name ?? null;
      const memory = {
        id: id ?? `m${list.length + 1}`, content, origin, courseId: courseId ?? null, courseName,
        expiresOn: expiresOn ?? null, expired: false, createdAt: now, updatedAt: now,
      };
      const next = id ? list.map((one) => (one.id === id ? memory : one)) : [...list, memory];
      localStorage.setItem("__shot-memory-data", JSON.stringify(next));
      return memory;
    },
    cmd_delete_assistant_memory: ({ id }) => {
      localStorage.setItem("__shot-memory-data", JSON.stringify(readShotMemories().filter((one) => one.id !== id)));
      return null;
    },
    cmd_set_assistant_memory_enabled: ({ enabled }) => {
      localStorage.setItem("__shot-memory-off", enabled ? "0" : "1");
      return null;
    },
    cmd_assistant_skills: () => readShotSkills(),
    cmd_save_assistant_skill: ({ id, name, instruction }) => {
      const list = readShotSkills();
      const skill = { id: id ?? `s${list.length + 1}`, name, instruction, created_at: now, updated_at: now };
      const next = id ? list.map((one) => (one.id === id ? skill : one)) : [...list, skill];
      localStorage.setItem("__shot-skills-data", JSON.stringify(next));
      return skill;
    },
    cmd_delete_assistant_skill: ({ id }) => {
      localStorage.setItem("__shot-skills-data", JSON.stringify(readShotSkills().filter((one) => one.id !== id)));
      return null;
    },
    // 课程问答：停在等回答那一刻。
    cmd_course_knowledge_chat_stream: () => new Promise(() => {}),
    cmd_assistant_ask: ({ requestId, query, skill }) => {
      // __shot-no-llm：没配大模型，提问直接被命令拒掉（失败的一轮给「去设置」）。
      if (localStorage.getItem("__shot-no-llm") === "1") {
        throw new Error("尚未配置可用的大模型（设置 → 大模型）");
      }
      const guided = localStorage.getItem("__shot-guided") === "1";
      const wantsCard = query.includes("复习卡");
      const wantsSteps = query.includes("推导");
      const wantsCode = query.includes("代码");
      // 示意图：问「流程 / 对比 / 顺序 / 分类 / 来回」各画一种。
      const diagramAnswers = {
        流程: "一轮训练就是前向、反向、更新三步，没收敛就回到前向再来一遍 [02:15]。\n\n```diagram\n{\"kind\": \"flow\", \"title\": \"一轮训练\", \"nodes\": [{\"id\": \"init\", \"label\": \"随机初始化参数\"}, {\"id\": \"fwd\", \"label\": \"前向计算损失\"}, {\"id\": \"grad\", \"label\": \"反向求梯度\"}, {\"id\": \"upd\", \"label\": \"沿负梯度更新参数\"}, {\"id\": \"done\", \"label\": \"损失不再下降，停\"}], \"edges\": [{\"from\": \"init\", \"to\": \"fwd\"}, {\"from\": \"fwd\", \"to\": \"grad\"}, {\"from\": \"grad\", \"to\": \"upd\", \"label\": \"乘学习率\"}, {\"from\": \"upd\", \"to\": \"fwd\", \"label\": \"没收敛\"}, {\"from\": \"upd\", \"to\": \"done\", \"label\": \"收敛\"}]}\n```\n\n学习率决定每次更新迈多大一步 [06:30]。",
        对比: "三种只差在每一步用多少样本算梯度 [12:00]。\n\n```diagram\n{\"kind\": \"compare\", \"title\": \"三种梯度下降\", \"columns\": [\"批量\", \"随机\", \"小批量\"], \"rows\": [{\"label\": \"每步用的样本\", \"cells\": [\"全部\", \"一个\", \"几十到几百个\"]}, {\"label\": \"每步的开销\", \"cells\": [\"大\", \"很小\", \"适中\"]}, {\"label\": \"损失曲线\", \"cells\": [\"平滑\", \"抖得厉害\", \"略有抖动\"]}]}\n```\n\n实践里几乎都用小批量。",
        顺序: "这一讲按这个顺序展开：\n\n```diagram\n{\"kind\": \"timeline\", \"title\": \"这一讲的顺序\", \"items\": [{\"when\": \"02:15\", \"label\": \"核心思想\", \"note\": \"沿负梯度方向一步步走\"}, {\"when\": \"06:30\", \"label\": \"学习率太大\", \"note\": \"在谷底两侧来回震荡\"}, {\"when\": \"09:45\", \"label\": \"学习率衰减\"}, {\"when\": \"12:00\", \"label\": \"三种变体\"}]}\n```",
        分类: "课上提到的优化方法可以这样归类：\n\n```diagram\n{\"kind\": \"tree\", \"title\": \"优化方法\", \"root\": {\"label\": \"优化方法\", \"children\": [{\"label\": \"一阶方法\", \"children\": [{\"label\": \"梯度下降\", \"children\": [{\"label\": \"批量\"}, {\"label\": \"随机\"}, {\"label\": \"小批量\"}]}, {\"label\": \"动量法\"}]}, {\"label\": \"自适应学习率\", \"children\": [{\"label\": \"AdaGrad\"}, {\"label\": \"Adam\"}]}]}}\n```",
        来回: "一次更新里三方是这样来回的：\n\n```diagram\n{\"kind\": \"sequence\", \"title\": \"一次参数更新\", \"actors\": [\"数据\", \"模型\", \"优化器\"], \"steps\": [{\"from\": \"数据\", \"to\": \"模型\", \"label\": \"送进一批样本\"}, {\"from\": \"模型\", \"to\": \"模型\", \"label\": \"算损失\"}, {\"from\": \"模型\", \"to\": \"优化器\", \"label\": \"交出梯度\"}, {\"from\": \"优化器\", \"to\": \"模型\", \"label\": \"按学习率改参数\"}]}\n```",
      };
      const diagramKey = Object.keys(diagramAnswers).find((key) => query.includes(key));
      const answer = diagramKey
        ? diagramAnswers[diagramKey]
        : skill
        ? "先打个比方：你蒙着眼下山，只能用脚探一探哪边更陡，然后朝那边迈一小步——这就是**梯度下降**。[03:00]\n\n准确地说：每一步把参数往负梯度方向挪一点，挪多远由学习率决定。\n\n最容易误解的一点：梯度指向的是**上坡**最陡的方向，所以要取负号往下走。"
        : guided
        ? query.includes("远")
          ? '对，步子迈得太远就会越过谷底，到了另一侧又往回迈——于是来回震荡。\n\n```socratic\n{"done":true,"summary":["步长 = 学习率 × 梯度，学习率大步子就大","步子太大会越过谷底，在两侧来回跳","所以损失曲线震荡甚至发散"],"answer":"学习率过大时更新步长过大，参数在最优点两侧来回跳，损失震荡或发散。"}\n```'
          : '先别急着记结论。想一想：每一步更新时，参数挪动的距离由什么决定？学习率很大的时候，这一步会迈多远？可以回看 [07:10] 老师画的那张图。\n\n```socratic\n{"step":1,"total":3,"options":["迈得很远","迈得很近","和学习率无关"],"hints":["更新公式：新参数 = 旧参数 − 学习率 × 梯度","把损失曲线想成一个山谷，步子太大会怎样？"],"answer":"步长和学习率成正比，学习率大，一步就迈得很远。","done":false}\n```'
        : wantsSteps
          ? "沿用课上 [07:10] 的例子，学习率取 1.2，看前几步参数怎么走。\n\n```scratch\n$L(w)=(w-3)^2$，所以 $L'(w)=2(w-3)$\n更新式：$w_{t+1}=w_t-\\eta\\,L'(w_t)=w_t-2.4(w_t-3)$\n~~化简得 $w_{t+1}-3=1.4(w_t-3)$~~\n化简得 $w_{t+1}-3=-1.4\\,(w_t-3)$\n从 $w_0=0$：$w_1=7.2$，$w_2=-2.88$，$w_3=11.23$\n$|{-1.4}|>1$，离最优点越来越远\n答：学习率 1.2 时参数在 3 两侧来回跳且越跳越远，发散。\n```"
          : wantsCard
          ? "按老师讲的两种情况，准备了两张卡，确认一下就加进复习。"
          : wantsCode
          ? "用学习率 1.2 跑五步，看参数怎么跳 [07:10]：\n\n```python\ndef step(w, lr):\n    return w - lr * 2 * (w - 3)\n\nw = 0\nfor i in range(5):\n    w = step(w, 1.2)\n    print(i + 1, round(w, 3))\n```\n\n每一步都越过谷底，而且越跳越远。"
          : "**梯度下降**每一步沿负梯度方向走一小步，学习率决定步子有多大。[03:00]\n\n老师讲了两种情况：\n\n1. 学习率太小：收敛很慢，要走很多步。\n2. 学习率太大：越过谷底，在两侧来回震荡，甚至发散 [07:10]。\n\n课上建议先从 0.01 试起，看损失曲线再调。\n\n```followups\n[\"学习率太小会怎样？\",\"怎么判断学习率合适\",\"举个震荡的例子\"]\n```";
      // 问「确认卡」：几种要点一下才算数的提案一起摆出来（改名、改设置、改 Obsidian、记住、删除）。
      const proposals = query.includes("确认卡")
        ? [
            { kind: "propose_rename", video_id: videos[0].id, course_name: courses[0].name, current_title: "01 什么是机器学习.mp4", new_title: "第 1 讲 什么是机器学习" },
            { kind: "propose_rename", video_id: videos[1].id, course_name: courses[0].name, current_title: "02 线性回归与最小二乘.mp4", new_title: "第 2 讲 线性回归与最小二乘" },
            { kind: "propose_setting", key: "theme", label: "主题", current: "浅色", value: "深色" },
            { kind: "propose_obsidian_edit", path: "数学/优化方法.md", heading: "学习率", operation: "replace", content: "学习率决定每一步迈多大。\n\n- 太大：越过谷底，来回震荡\n- 太小：收敛很慢\n- 先从 0.01 试起", previous: "学习率决定每一步迈多大。\n\n- 太大：不收敛" },
            { kind: "propose_remember", content: "讲优化方法时先画损失曲线再给公式" },
            { kind: "propose_import", url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2", title: "反向传播，一步一步算", course_id: courses[0].id, course_name: courses[0].name, subtitle_only: true },
            { kind: "propose_delete", video_id: videos[8]?.id ?? videos[0].id, course_name: courses[0].name, title: "09 注意力机制与 Transformer.mp4" },
          ]
        : null;
      const actions = guided
        ? []
        : proposals ?? (wantsCard
          ? [
              { kind: "propose_create_card", video_id: videos[2].id, video_title: videos[2].title, front: "学习率太大会怎样？", back: "每步越过谷底，在两侧来回震荡，甚至发散。", at_ms: 430_000 },
              { kind: "propose_create_card", video_id: videos[2].id, video_title: videos[2].title, front: "学习率太小会怎样？", back: "收敛很慢，要走很多步。", at_ms: 400_000 },
            ]
          : [{ kind: "seek_to", at_ms: 430_000 }]);
      setTimeout(() => {
        window.__emit(`assistant-stream:${requestId}`, { type: "started" });
        window.__emit(`assistant-stream:${requestId}`, {
          type: "attached",
          items: [
            { kind: "lecture", name: videos[2].title, lines: [], count: 18420, earlier: false },
            { kind: "memory", name: null, lines: ["在准备 12 月的考研数学，每天晚上学两小时", "喜欢先看例子再看定义"], count: null, earlier: false },
            { kind: "memory", name: courses[0].name, lines: ["术语给出英文原词"], count: null, earlier: false },
            { kind: "mastery", name: null, lines: ["学习率：费曼复述讲到 2/3 个要点、讲错 1 处；复习卡 4 张，复习过 3 张，现在平均约记得 60%；还有 1 道错题没赢回来"], count: null, earlier: false },
            { kind: "vault", name: null, lines: ["数学/优化方法.md", "读书笔记/深度学习 第八章.md"], count: null, earlier: false },
            { kind: "history", name: null, lines: [], count: 2, earlier: false },
          ],
        });
        window.__emit(`assistant-stream:${requestId}`, {
          type: "done",
          reply: { answer, canceled: false, hit_turn_limit: false, actions, turns: 2, tools_used: ["search_content", "get_transcript_around"], usage: { prompt_tokens: 5200, completion_tokens: 180, reasoning_tokens: 0, cached_tokens: 4800 }, history: [] },
        });
      }, 50);
      return null;
    },
    // 拍题找讲解：识字给一段题目文字，检索给两段最相关 + 一段可能相关。
    // 手机上的存储占用（设置 → 存储）。
    cmd_storage_usage: () => ({
      total_bytes: 3_865_470_566,
      video_bytes: 2_254_857_830,
      derived_bytes: 612_368_384,
      trash_video_bytes: 322_122_547,
      trash_derived_bytes: 41_943_040,
      trashed_count: 2,
      other_bytes: 634_178_765,
    }),
    cmd_paddle_ocr_status: () => ({
      available: true,
      installed: localStorage.getItem("__shot-paddle") === "installed",
      downloadSize: 31_114_837,
      sizeOnDisk: localStorage.getItem("__shot-paddle") === "installed" ? 31_114_837 : 0,
    }),
    cmd_ocr_image: () => localStorage.getItem("__shot-ocr") ?? "设损失函数 L(w)=(w-3)²，学习率 η=1.2，从 w=0 开始做梯度下降，参数会怎样变化？",
    cmd_find_explanations: () => ({
      hits: [
        { video_id: videos[2].id, video_title: videos[2].title, start_ms: 430_000, end_ms: 520_000, snippet: "学习率太大时，每一步都越过谷底，在两侧来回震荡，甚至发散。", slide_image: null, slide_page: null, matched_by: "text", strong: true },
        { video_id: videos[2].id, video_title: videos[2].title, start_ms: 180_000, end_ms: 230_000, snippet: "更新公式：w ← w − η·∇L(w)，步长由学习率和梯度共同决定。", slide_image: null, slide_page: null, matched_by: "text", strong: true },
        { video_id: videos[1].id, video_title: videos[1].title, start_ms: 600_000, end_ms: 640_000, snippet: "最小二乘的损失是一个开口向上的抛物面。", slide_image: null, slide_page: null, matched_by: "text", strong: false },
      ],
      concepts: [
        { concept_id: "k1", name: "学习率", video_id: videos[2].id, start_ms: 420_000 },
        { concept_id: "k2", name: "梯度下降", video_id: videos[2].id, start_ms: 60_000 },
      ],
    }),
    // 精华版：一段闲聊、一段课务、一段重复讲解（各档力度都有东西可看）。
    cmd_get_highlights: () => [
      { start_ms: 95_000, end_ms: 150_000, kind: "chitchat", level: 1, reason: "聊上周的球赛" },
      { start_ms: 600_000, end_ms: 660_000, kind: "repeat", level: 2, reason: "把公式又念了一遍" },
      { start_ms: 900_000, end_ms: 960_000, kind: "admin", level: 1, reason: "布置作业" },
    ],
    // 费曼复述：讲到两点、漏一点、讲错一处。
    cmd_feynman_attempts: () => [],
    cmd_feynman_mastered: () => [],
    cmd_feynman_mastery_summary: () => [3, 8],
    // 讲给同学听：照顺序回开场 → 追问 → 想错 → 复述。
    cmd_teach_turn: ({ turns, restate }) => {
      const said = turns.filter((turn) => turn.who === "student").length;
      const line = restate
        ? { kind: "restate", text: "我听懂的是：站在坡上，每次沿着最陡的方向往下走一小步，走多大一步叫学习率。步子太大会冲过头，在谷底两边来回跳，所以不是越大越好。" }
        : [
            { kind: "open", text: "上课走神了，梯度下降到底是往哪儿下降啊？" },
            { kind: "ask", text: "往下走我懂了，那每一步走多远是谁定的？" },
            { kind: "misconception", text: "那学习率越大，不就越快走到谷底吗？" },
            { kind: "ack", text: "哦，所以步子得合适才行。" },
          ][Math.min(said, 3)];
      return {
        turn: { who: "student", ...line },
        plan: { points: ["沿负梯度方向更新", "学习率决定步长"], misconception: "学习率越大越快到谷底" },
        closed: false,
      };
    },
    // 讲完让同学做两道题：一道照对的答对，一道照讲错的那句答错。
    cmd_teach_exam_ready: () => 2,
    cmd_teach_exam: () => {
      const question = (stem, options, answer, explanation, ref_ms) => ({ type: "single", stem, options, answer, explanation, ref_ms });
      const me = (text) => ({ who: "me", text });
      const student = (kind, text) => ({ who: "student", kind, text });
      const turns = [
        student("open", "上课走神了，梯度下降到底是往哪儿下降啊？"),
        me("每一步都沿着负梯度的方向走一小步，就是最陡的下坡方向。"),
        student("ask", "往下走我懂了，那每一步走多远是谁定的？"),
        me("走多远由学习率决定。学习率越大收敛越快。"),
        student("misconception", "那学习率越大，不就越快走到谷底吗？"),
        me("也不是，太大会冲过头，在谷底两边来回跳。"),
      ];
      return {
        id: "f1",
        topic_key: "range:x:0",
        explanation: turns.filter((turn) => turn.who === "me").map((turn) => turn.text).join("\n"),
        created_at: now,
        teach: {
          turns,
          corrected: true,
          exam: [
            {
              video_id: videos[2].id,
              question: question("梯度下降每一步朝哪个方向更新参数？", ["梯度方向 $\\nabla L$", "负梯度方向 $-\\nabla L$", "随机方向"], "负梯度方向 $-\\nabla L$", "负梯度是函数值下降最快的方向。", 200_000),
              outcome: "correct", picked: [1], judged: null, basis: "每一步都沿着负梯度的方向走一小步", source: "me", say: "你说是最陡的下坡方向，那就是负梯度",
            },
            {
              video_id: videos[2].id,
              question: question("把学习率调小到原来的十分之一，最可能看到什么？", ["收敛变慢", "损失来回震荡", "损失变成负数"], "收敛变慢", "步长变小，走到同一处要更多步。", 450_000),
              outcome: "untaught", picked: [], judged: null, basis: null, source: null, say: "你只说了太大会怎样，没说太小",
            },
          ],
        },
        result: {
          covered: [
            { point: "沿负梯度方向一步步更新参数", quote: "每一步都沿着负梯度的方向走一小步" },
            { point: "步长由学习率决定", quote: "走多远由学习率决定" },
          ],
          missed: [{ point: "学习率过大会在谷底两侧震荡", video_id: videos[2].id, ref_ms: 430_000 }],
          wrong: [{ quote: "学习率越大收敛越快", correction: "过大反而会震荡甚至发散，太小才是收敛慢", video_id: videos[2].id, ref_ms: 450_000 }],
          comment: "更新方向和步长讲清楚了，再补上学习率过大会怎样。",
        },
      };
    },
    cmd_feynman_evaluate: ({ explanation, turns }) => ({
      id: "f1",
      topic_key: "range:x:0",
      explanation: turns ? turns.filter((turn) => turn.who === "me").map((turn) => turn.text).join("\n") : explanation,
      teach: turns ? { turns, corrected: true } : null,
      created_at: now,
      result: {
        covered: [
          { point: "沿负梯度方向一步步更新参数", quote: "每一步都沿着负梯度的方向走一小步" },
          { point: "步长由学习率决定", quote: "走多远由学习率决定" },
        ],
        missed: [{ point: "学习率过大会在谷底两侧震荡", video_id: videos[2].id, ref_ms: 430_000 }],
        wrong: [{ quote: "学习率越大收敛越快", correction: "过大反而会震荡甚至发散，太小才是收敛慢", video_id: videos[2].id, ref_ms: 450_000 }],
        comment: "更新方向和步长讲清楚了，再补上学习率过大会怎样。",
      },
    }),
    // __shot-slow-ai：生成一直不返回，用来拍「后台任务」进行中的样子。
    // __shot-ai-ms：过这么多毫秒才写完；写成 "-3000" 是过 3 秒后失败，用来拍完成提示。
    cmd_generate_ai: () => {
      try {
        const ms = Number(localStorage.getItem("__shot-ai-ms") ?? 0);
        if (ms) return new Promise((resolve, reject) => setTimeout(() => (ms > 0 ? resolve(null) : reject(new Error("timeout"))), Math.abs(ms)));
        if (localStorage.getItem("__shot-slow-ai") === "1") return new Promise(() => {});
      } catch {
        // 存储不可用：按立即完成处理
      }
      return null;
    },
    // __shot-empty：模拟第一次打开、一门课都没有（tour 场景用）。
    // 进度条上的学习痕迹：几张有出处的卡，其中一张答错过。
    cmd_card_marks: () => [
      { card_id: "k1", source_ms: 190_000, lapses: 0 },
      { card_id: "k2", source_ms: 420_000, lapses: 1 },
      { card_id: "k3", source_ms: 640_000, lapses: 0 },
      { card_id: "k4", source_ms: 1_120_000, lapses: 2 },
    ],
    cmd_mistake_cards: () => [
      { card_id: "k2", video_id: "v3", course_id: "c1", front: "学习率太大时，损失曲线会出现什么现象？", back: "在谷底两侧来回震荡，甚至发散。", source_ms: 420_000, lapses: 2, streak: 3, needs_variant: true, can_variant: true },
      { card_id: "k4", video_id: "v3", course_id: "c1", front: "小批量梯度下降相比全量有什么好处？", back: "每步更便宜，噪声还有助于跳出鞍点。", source_ms: 1_120_000, lapses: 1, streak: 0, needs_variant: false, can_variant: true },
    ],
    cmd_card_history: () => {
      const day = 86_400_000;
      const t0 = Date.now() - 21 * day;
      return {
        card_id: "k1", front: "Q", created_at: t0,
        reviews: [
          { ts: t0, rating: 3, stability: 2.3 },
          { ts: t0 + 3 * day, rating: 3, stability: 7.1 },
          { ts: t0 + 9 * day, rating: 2, stability: 9.4 },
          { ts: t0 + 13 * day, rating: 3, stability: 21.5 },
        ],
        due_at: t0 + 34 * day, factor: 19 / 81, decay: -0.5,
      };
    },
    // 收集册的四种卡面：点亮、褪色、待点亮，k4 没有卡（剪影）。
    cmd_concept_mastery: () => [
      {
        concept_id: "k1",
        cards: 3,
        reviewed: 3,
        retention: 0.94,
        last_reviewed: now - 2 * 86_400_000,
        open_mistakes: 1,
        feynman: { covered: 3, total: 4, wrong: 0, clear: false, asked: 3, at: now - 5 * 86_400_000 },
        guessed_right: 1,
        sure_wrong: 1,
        variants: 4,
        variants_right: 3,
      },
      { concept_id: "k2", cards: 2, reviewed: 2, retention: 0.62, last_reviewed: now - 9 * 86_400_000, open_mistakes: 0, feynman: null, guessed_right: 0, sure_wrong: 0, variants: 0, variants_right: 0 },
      // 考纲对照的场景里这个已经讲清过，好有一条「掌握了」。
      { concept_id: "k3", cards: 1, reviewed: 0, retention: null, last_reviewed: null, open_mistakes: 0, feynman: localStorage.getItem("__shot-syllabus") ? { covered: 4, total: 4, wrong: 0, clear: true, asked: 0, at: now - 3 * 86_400_000 } : null, guessed_right: 0, sure_wrong: 0, variants: 0, variants_right: 0 },
    ],
    // 错题变式：只有场景 mistake-variant 打开时才有；window.__variantMakingMs 是「现出一道」要等多久。
    cmd_prepare_variant: async ({ cardId }) => {
      if (!window.__variantMakingMs || cardId !== "d1") return null;
      await new Promise((resolve) => setTimeout(resolve, window.__variantMakingMs));
      return {
        id: "variant-1",
        changed: "number",
        question: {
          type: "single",
          stem: "$f(x)=x^2$，从 $x=1$ 出发做梯度下降，学习率取 $1.2$。前两步会怎样？",
          options: ["$x$ 的绝对值越来越小，收敛到 $0$", "$x$ 在 $0$ 两侧来回跳，绝对值越来越大", "$x$ 停在 $1$ 不动"],
          answer: "$x$ 在 $0$ 两侧来回跳，绝对值越来越大",
          explanation: "梯度是 $2x$，第一步 $x=1-1.2\\times 2=-1.4$，第二步 $x=1.96$：每一步都跨过谷底，而且越跨越远。",
          ref_ms: 420_000,
        },
      };
    },
    // 错题本里点「来一道变式」：简答题。
    cmd_request_variant: async () => {
      await new Promise((resolve) => setTimeout(resolve, window.__variantMakingMs ?? 0));
      return {
        id: "variant-2",
        changed: "context",
        question: {
          type: "short",
          stem: "同一套数据，一个同学每看完 $32$ 条就更新一次参数，另一个看完全部 $60000$ 条才更新一次。同样跑一个小时，为什么前一个往往先训练好？",
          answer: "看一小批就更新，每步算得便宜，同样的时间里能走很多步；小批量带来的噪声还可能帮它跳出鞍点。",
          key_points: ["每步更便宜，同样时间更新次数多", "噪声有助于跳出鞍点"],
          explanation: "小批量的梯度是全量梯度的估计：方向大致对，但便宜得多。",
          ref_ms: 1_120_000,
        },
      };
    },
    cmd_answer_variant: ({ outcome, confidence }) => ({ won: outcome === "correct" && confidence !== "guess" }),
    // 练习作答：答错、对一部分、猜对的收进错题本。
    cmd_record_quiz_answer: ({ outcome, confidence }) => ({
      mistake: outcome !== "correct" || confidence === "guess",
    }),
    // 学习面板「把握和实际」。
    // 模拟考：一套六题的卷子（单选、多选、判断、填空），两次历史成绩。
    // 要了照错题出的新题：第一道单选换成新出的；要两秒，好拍到等的样子。
    cmd_mock_exam_fresh_count: () => 3,
    cmd_draw_mock_exam: async ({ fresh }) => {
      if (fresh) await new Promise((resolve) => setTimeout(resolve, 2_000));
      const q = (question, concept, title = "03 梯度下降的直觉.mp4", video = "v3") => ({
        course_id: "c1", video_id: video, video_title: title, concept_id: concept?.[0] ?? null, concept_name: concept?.[1] ?? null, variant: null,
        question, time_ms: question.type === "multi" || question.type === "fill" ? 90_000 : 60_000,
      });
      const gd = ["k1", "梯度下降"];
      const decay = ["k2", "学习率衰减"];
      const reg = ["k4", "正则化"];
      return {
        available: 26, time_limit_ms: 7 * 60_000, fresh_error: null,
        questions: [
          ...(fresh ? [{
            ...q({ type: "single", stem: "把学习率从 0.01 调到 1 以后，损失在 2.1 和 3.4 之间来回跳。下一步先试：", options: ["把学习率调小", "再多训练几轮", "换一个更大的模型", "减少训练数据"], answer: "把学习率调小", explanation: "07:10 学习率过大会在谷底两侧来回越过。", ref_ms: 430_000 }, gd),
            variant: { id: "x1", changed: "number" },
          }] : []),
          q({ type: "single", stem: "训练一个房价模型时，损失曲线前几轮大幅上下跳动、始终降不下去。最可能的原因是：", options: ["数据量太少", "学习率过大，在谷底两侧来回越过", "模型太简单", "迭代轮数不够"], answer: "学习率过大，在谷底两侧来回越过", explanation: "07:10 老师讲学习率过大会在谷底两侧震荡。", ref_ms: 430_000 }, gd),
          q({ type: "single", stem: "L2 正则化会让权重怎样变化？", options: ["倾向于变小", "倾向于变大", "变成稀疏的 0", "不受影响"], answer: "倾向于变小", explanation: "15:00 L2 正则让权重倾向于变小。", ref_ms: 900_000 }, reg, "05 过拟合、正则化与偏差方差.mp4", "v5"),
          q({ type: "multi", stem: "下面哪些做法能缓解训练时的震荡？", options: ["把学习率调小", "使用学习率衰减", "增大批量大小", "把学习率调大"], answer: ["把学习率调小", "使用学习率衰减", "增大批量大小"], explanation: "08:20 学习率与批量的讨论。", ref_ms: 500_000 }, decay),
          q({ type: "judge", stem: "梯度下降每一步都沿负梯度方向更新参数。", answer: true, ref_ms: 180_000 }, gd),
          q({ type: "judge", stem: "学习率衰减是在训练前期逐步减小步长。", answer: false, explanation: "08:00 是训练后期逐步减小。", ref_ms: 480_000 }, decay),
          q({ type: "fill", stem: "参数更新公式是 θ ← θ − ____ · ∇L，其中这个系数叫作 ____。", answer: "η / eta / α | 学习率 / 步长", explanation: "03:00 更新公式。", ref_ms: 180_000 }, gd),
        ],
      };
    },
    cmd_submit_mock_exam: ({ startedAt, timeLimitMs, answers }) => {
      const count = (outcome) => answers.filter((a) => a.outcome === outcome).length;
      const total = answers.length;
      const correct = count("correct");
      const partial = count("partial");
      return {
        summary: {
          id: "m-new", name: null, started_at: startedAt, finished_at: startedAt + 4 * 60_000 + 12_000,
          time_limit_ms: timeLimitMs, total, correct, partial, wrong: count("wrong"), blank: count("blank"),
          score: Math.round(((correct + partial * 0.5) / total) * 100),
        },
        filed: count("wrong") + count("partial"),
        previous_score: 70,
      };
    },
    cmd_mock_exam_history: () => [
      { id: "m2", name: "期中考试", started_at: now - 2 * DAY - 14 * 60_000, finished_at: now - 2 * DAY, time_limit_ms: 15 * 60_000, total: 10, correct: 7, partial: 0, wrong: 2, blank: 1, score: 70 },
      { id: "m1", name: null, started_at: now - 6 * DAY - 22 * 60_000, finished_at: now - 6 * DAY, time_limit_ms: 25 * 60_000, total: 20, correct: 11, partial: 2, wrong: 6, blank: 1, score: 60 },
    ],
    cmd_quiz_calibration: () => [
      { confidence: "sure", answered: 24, correct: 19, partial: 2 },
      { confidence: "unsure", answered: 11, correct: 6, partial: 1 },
      { confidence: "guess", answered: 7, correct: 2, partial: 0 },
    ],
    cmd_list_courses: () => {
      try {
        if (localStorage.getItem("__shot-empty") === "1") return [];
      } catch {
        // 存储不可用：按有课处理
      }
      // __shot-many-courses：再加几门空课，课程多于 4 门时主页叠成牌堆。
      let list = courses;
      try {
        if (localStorage.getItem("__shot-many-courses") === "1") list = courses.concat(extraCourses);
      } catch {
        // 存储不可用：按三门课处理
      }
      return list.map((course) => ({
        ...course,
        folder_count: course.id === "c1" && withFolders() ? folders.length : 0,
      }));
    },
    cmd_reorder_courses: ({ orderedIds }) => {
      const byId = new Map(courses.map((course) => [course.id, course]));
      courses.splice(0, courses.length, ...orderedIds.map((id) => byId.get(id)));
      courses.forEach((course, index) => (course.sort_order = index));
    },
    cmd_set_course_color: ({ id, color }) => {
      const course = courses.find((c) => c.id === id);
      if (course) course.color = color;
    },
    // __shot-folders：机器学习导论分成两章（文件夹场景用），其余场景保持平铺。
    cmd_list_folders: ({ courseId }) => (courseId === "c1" && withFolders() ? folders : []),
    cmd_create_folder: ({ courseId, parentId, name }) => {
      const folder = {
        id: `f${folders.length + 1}`, course_id: courseId, parent_id: parentId, name, color: null,
        order_index: 100 + folders.length, created_at: now, updated_at: now,
      };
      folders.push(folder);
      return folder;
    },
    cmd_rename_folder: ({ id, name }) => {
      const folder = folders.find((f) => f.id === id);
      if (folder) folder.name = name;
    },
    cmd_set_folder_color: ({ id, color }) => {
      const folder = folders.find((f) => f.id === id);
      if (folder) folder.color = color;
    },
    cmd_delete_folder: ({ id }) => {
      const index = folders.findIndex((f) => f.id === id);
      if (index >= 0) folders.splice(index, 1);
    },
    cmd_move_items: ({ folderId, items }) => {
      for (const item of items) {
        const list = item.kind === "folder" ? folders : videos;
        const row = list.find((x) => x.id === item.id);
        if (row && item.kind === "folder") row.parent_id = folderId;
        if (row && item.kind === "video") row.folder_id = folderId;
      }
    },
    cmd_reorder_container: ({ items }) => {
      items.forEach((item, index) => {
        const row = (item.kind === "folder" ? folders : videos).find((x) => x.id === item.id);
        if (row) row.order_index = index;
      });
      videos.sort((a, b) => a.order_index - b.order_index);
    },
    // 搜索：标题子串 + 一条写死的笔记命中 + 两条文稿命中（演示「也搜文稿」打开后的样子）。
    // 命令面板的全局搜索：借课程搜索的假数据，带上课程名。
    cmd_search_all: ({ query }) => {
      if ([...query.trim()].length < 2) return [];
      const course = courses[0];
      return handlers.cmd_search_course({ courseId: course.id, folderId: null, query }).hits.map((hit) => ({
        ...hit,
        course_id: course.id,
        course_name: course.name,
      }));
    },
    cmd_search_course: ({ courseId, folderId, query }) => {
      if (courseId !== "c1") return { hits: [], transcripts_included: true };
      const scope = (video) => !folderId || !withFolders() || video.folder_id === folderId;
      const q = query.toLowerCase();
      const hits = videos.filter(scope).flatMap((video) => {
        const titleMatch = video.title.toLowerCase().includes(q);
        const note = video.id === "v2" && "梯度".includes(q) ? "…最小二乘也可以用梯度下降来解，学习率选得太大会发散…" : null;
        const lines =
          video.id === "v3" && q === "梯度"
            ? [
                { start_ms: 63_000, snippet: "梯度就是函数在当前点增长最快的方向" },
                { start_ms: 245_000, snippet: "所以我们沿着负梯度方向走一小步" },
              ]
            : [];
        if (!titleMatch && !note && !lines.length) return [];
        return [{
          video_id: video.id, title: video.title, folder_id: withFolders() ? video.folder_id : null,
          title_match: titleMatch, note_snippet: note, transcript_hits: lines,
          transcript_count: lines.length ? 7 : 0,
        }];
      });
      hits.sort((a, b) => Number(b.title_match) - Number(a.title_match));
      return { hits, transcripts_included: true };
    },
    // __shot-shuffled：课程里的视频顺序被打乱（拍「按讲次排序」按钮）。
    cmd_list_videos: ({ courseId }) => {
      if (courseId !== "c1") return [];
      // __shot-remote / __shot-drive：「03 梯度下降的直觉」这台设备上没有文件（从别的设备同步来 / 网盘在线看）。
      const remote = localStorage.getItem("__shot-remote") === "1" || localStorage.getItem("__shot-drive") === "1" || localStorage.getItem("__shot-lan") === "1";
      const list = videos
        .map((video) => (withFolders() ? video : { ...video, folder_id: null }))
        .map((video) =>
          remote && video.id === "v3"
            ? { ...video, file_path: "", source_type: "url", source_uri: "http://192.168.1.5:5244/dav/%E8%AF%BE/03.mp4" }
            : video,
        );
      // __shot-drive-dup：第 1 个视频是从网盘下过来的（网盘导入对话框里那一行标「已在课程里」）。
      if (localStorage.getItem("__shot-drive-dup") === "1") {
        list[0] = { ...list[0], source_type: "url", source_uri: `http://192.168.1.5:5244/dav/${encodeURI("百度网盘/2027 申论系统班/第01讲 概括题的作答逻辑.mp4")}` };
      }
      // __shot-online-merge：第 3 讲是从 B 站下载的，在线学习时给它记过笔记。
      if (localStorage.getItem("__shot-online-merge") === "1") {
        list[2] = { ...list[2], source_type: "bilibili", source_uri: "https://www.bilibili.com/video/BV1Et411j72N" };
      }
      // __shot-online-lecture：第 3 讲是在线整理的 B 站视频（没有文件，画面在 B 站看）。
      if (localStorage.getItem("__shot-online-lecture") === "1") {
        list[2] = { ...list[2], file_path: "", source_type: "bilibili", source_uri: "https://www.bilibili.com/video/BV1Et411j72N?p=3", bilibili_cid: "279786" };
      }
      if (textbookOn()) list.push(textbookVideo());
      if (localStorage.getItem("__shot-shuffled") !== "1") return list;
      return [7, 2, 0, 5, 1, 8, 3, 6, 4].map((i, order_index) => ({ ...list[i], order_index }));
    },
    cmd_video_cover: ({ videoId }) => cover(videoId),
    // —— 窗外的天气：__shot-weather 指定天气（默认小雨）——
    cmd_weather_now: () => ({
      condition: localStorage.getItem("__shot-weather") || "drizzle",
      is_day: true,
      temperature_c: 9.6,
      sunrise_ms: null,
      sunset_ms: null,
      fetched_at: now,
    }),
    cmd_weather_find_place: () => [
      { name: "上海", region: "中国", latitude: 31.22, longitude: 121.46 },
      { name: "上海市", region: "吉林，中国", latitude: 43.5, longitude: 125.2 },
    ],
    // —— 铅笔批注：设 __shot-pencil 时笔记页边有三条 ——
    cmd_note_annotations: () => (localStorage.getItem("__shot-pencil") === "1" ? pencilNotes : []),
    // __shot-note-links：别的讲的笔记用 [[ ]] 链到这一讲 / 这个知识点。
    cmd_note_backlinks: ({ kind }) =>
      localStorage.getItem("__shot-note-links") !== "1"
        ? []
        : kind === "video"
          ? [
              { video_id: "v5", video_title: "05 过拟合、正则化与偏差方差.mp4", snippet: "…正则项的系数也要调，调法和 03 梯度下降的直觉 里讲的学习率一样：先粗后细，看验证集上的损失…", mentions: 2, ms: 912_000 },
              { video_id: "v2", video_title: "02 线性回归与最小二乘.mp4", snippet: "最小二乘有解析解，但特征一多就求不动了，这时改用梯度下降（03 梯度下降的直觉）。", mentions: 1, ms: null },
            ]
          : [
              { video_id: "v3", video_title: "03 梯度下降的直觉.mp4", snippet: "学习率太大会在谷底两侧来回震荡，后期改用 学习率衰减 让步子越走越小。", mentions: 1, ms: 405_000 },
              { video_id: "v5", video_title: "05 过拟合、正则化与偏差方差.mp4", snippet: "…带正则的损失照样用 梯度下降 求，每一步多减一项 λw…", mentions: 3, ms: 1_385_000 },
            ],
    cmd_annotate_notes: () => pencilNotes,
    cmd_erase_note_annotation: () => null,
    // —— 黑板封面：AI 判断的学科 / 关键术语 / 新学科的图 ——
    // 设 __shot-ai-covers 时，第二门课给关键术语（通用黑板），第三门课给一幅 AI 画的图。
    cmd_course_covers: () => [],
    cmd_classify_course_cover: ({ courseId }) => {
      const ai = localStorage.getItem("__shot-ai-covers") === "1";
      const base = { course_id: courseId, terms: [], art: null, source: "ai", updated_at: now };
      if (ai && courseId === "c2") return { ...base, kind: "generic", terms: ["虹鳟", "生食标准", "寄生虫"] };
      if (ai && courseId === "c3")
        return {
          ...base,
          kind: "custom",
          terms: ["三文鱼"],
          art: [
            { t: "path", d: "M168 96 C 190 66 240 66 262 96 C 240 126 190 126 168 96 Z" },
            { t: "path", d: "M262 96 L 288 76 L 284 96 L 288 116 Z" },
            { t: "circle", cx: 186, cy: 90, r: 3 },
            { t: "path", d: "M200 80 C 206 90 206 102 200 112 M218 78 C 224 90 224 102 218 114 M236 80 C 242 90 242 102 236 112" },
            { t: "line", x1: 160, y1: 146, x2: 290, y2: 146 },
            { t: "text", x: 164, y: 140, s: 13, v: "Salmo salar" },
          ],
        };
      const kinds = { c1: "ml", c2: "linear", c3: "systems", c4: "economics", c5: "language", c6: "datastruct" };
      return { ...base, kind: kinds[courseId] ?? "generic" };
    },
    cmd_set_course_cover_kind: ({ courseId, kind }) => ({ course_id: courseId, kind, terms: [], art: null, source: "user", updated_at: now }),
    // 场景可以换成一段真画面（window.__mockMediaUrl，见 workbench-video-tone）。
    cmd_media_url: ({ videoId }) => window.__mockMediaUrl ?? mediaUrl(videoId),
    // —— 多设备同步 / 局域网直连播放 / 从网盘导入 ——
    // __shot-openlist：同步用的是 OpenList，下面挂着三个网盘，存在百度那个里。
    // 主界面的「同步」按钮：点一下跑 1.5 秒，跑完时间换成刚刚。__shot-sync：
    // fail（后台一直连不上，点了也不行）/ off（没开同步，按钮不出现）。
    cmd_remote_sync_now: async () => {
      const report = (patch) => window.__emit("remote-sync:status", Object.assign(syncState, patch));
      report({ running: true });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (localStorage.getItem("__shot-sync") === "fail") {
        report({ running: false, lastError: SYNC_DOWN });
        throw SYNC_DOWN;
      }
      report({ running: false, lastSuccessAt: Date.now(), lastError: null });
      return { pushed: 2, pulled: 0, applied: 0, parked: 0, pending: 0 };
    },
    cmd_remote_sync_drives: () => ["百度网盘", "阿里云盘", "115"],
    cmd_remote_sync_test: ({ folder }) =>
      folder.includes("/") ? { devices: 2, drives: [] } : { devices: 0, drives: ["百度网盘", "阿里云盘", "115"] },
    cmd_remote_sync_status: () => ({
      enabled: localStorage.getItem("__shot-sync") !== "off",
      ...(localStorage.getItem("__shot-openlist") === "1"
        ? { url: "http://192.168.1.5:5244/dav/", folder: "CoursePilot", user: "admin" }
        : { url: "https://dav.jianguoyun.com/dav/", folder: "CoursePilot", user: "me@example.com" }),
      hasPassword: true,
      deviceId: "d-mac",
      deviceName: "Mac（MacBook-Pro）",
      pending: 0,
      devices: [
        { deviceId: "d-win", name: "Windows（DESKTOP-7Q2）", platform: "windows", seenAt: now - 25 * 60_000 },
        { deviceId: "d-phone", name: "安卓", platform: "android", seenAt: now - 3 * DAY },
      ],
      state: syncState,
      uploadMedia: true,
      uploadSlides: true,
      syncLlm: (localStorage.getItem("__shot-e2ee") ?? "on") === "on",
      encrypted: (localStorage.getItem("__shot-e2ee") ?? "on") === "on",
      media: { uploading: { kind: "video", videoId: "v5", title: "05 过拟合、正则化与偏差方差.mp4", sent: 180 * 1024 * 1024, total: 420 * 1024 * 1024 }, lastError: null },
    }),
    // 设置 → 网络：自定义代理（带用户名、存过密码），试连三处：境外走代理、B 站直连、一处代理连不上。
    cmd_network_proxy_get: () => ({
      settings: { mode: "custom", url: "http://me@127.0.0.1:7890", domesticDirect: true, bypass: "corp.lan" },
      hasPassword: true,
      domestic: ["bilibili.com", "bilivideo.com", "hdslb.com", "chaoxing.com", "deepseek.com", "aliyuncs.com"],
    }),
    cmd_network_proxy_save: (args) => ({
      settings: args?.settings,
      hasPassword: true,
      domestic: ["bilibili.com", "bilivideo.com", "hdslb.com", "chaoxing.com", "deepseek.com", "aliyuncs.com"],
    }),
    cmd_network_proxy_test: () => [
      { target: "overseas", name: "", host: "www.gstatic.com", direct: false, ok: true, ms: 231, status: 204, failure: null, detail: null },
      { target: "bilibili", name: "", host: "api.bilibili.com", direct: true, ok: true, ms: 48, status: 200, failure: null, detail: null },
      { target: "llm", name: "DeepSeek", host: "api.deepseek.com", direct: true, ok: true, ms: 62, status: 404, failure: null, detail: null },
      { target: "llm", name: "Claude", host: "api.anthropic.com", direct: false, ok: false, ms: null, status: null, failure: "proxy", detail: "error sending request: proxy refused the connection" },
    ],
    cmd_semantic_status: () => ({
      backend: "local",
      localSupported: true,
      localModel: "bge-m3",
      cloudProfile: null,
      cloudModel: null,
      models: [
        { id: "bge-small-zh", name: "BGE Small 中文", description: "轻量、速度快，适合旧电脑", size: 24 * 1024 * 1024, installed: true, sizeOnDisk: 23 * 1024 * 1024 },
        { id: "bge-m3", name: "BGE-M3（多语言）", description: "中英混排和长句的效果更好", size: 570 * 1024 * 1024, installed: true, sizeOnDisk: 562 * 1024 * 1024 },
        { id: "qwen3-embedding-0.6b", name: "Qwen3 Embedding 0.6B", description: "中文语义更准，占用也更大", size: 1200 * 1024 * 1024, installed: false, sizeOnDisk: 0 },
      ],
      active: true,
      indexed: 63,
      total: 78,
      progress: { running: true, pending: 15, done: 4, currentTitle: "04 逻辑回归与分类.mp4", lastError: null },
      rerankProfile: null,
      rerankModel: null,
    }),
    // __shot-chaoxing-login：还没登录超星（导入对话框停在登录那一步）。
    cmd_chaoxing_status: () => ({ loggedIn: localStorage.getItem("__shot-chaoxing-login") !== "1" }),
    cmd_chaoxing_courses: () => [
      { courseId: "1", clazzId: "11", cpi: "9", title: "机器学习（2026 春）", teacher: "张华 · 计算机学院" },
      { courseId: "2", clazzId: "22", cpi: "9", title: "高等数学 A（下）", teacher: "李明" },
      { courseId: "3", clazzId: "33", cpi: "9", title: "大学物理实验——力学与热学部分的数据处理方法", teacher: "物理实验中心" },
    ],
    cmd_chaoxing_course_videos: () => {
      const v = (id, title, chapter) => ({ url: `https://mooc1.chaoxing.com/ananas/status/${id}`, objectId: id, title, chapter });
      return [
        v("a1", "1.1 课程介绍", "第一章 绪论"),
        v("a2", "1.2 什么是机器学习", "第一章 绪论"),
        v("a3", "1.3 基本术语与假设空间", "第一章 绪论"),
        v("b1", "2.1 经验误差与过拟合", "第二章 模型评估与选择"),
        v("b2", "2.2 评估方法（1）", "第二章 模型评估与选择"),
        v("b3", "2.2 评估方法（2）", "第二章 模型评估与选择"),
        v("c1", "3.1 线性回归", "第三章 线性模型"),
        v("c2", "3.2 对数几率回归", "第三章 线性模型"),
      ];
    },
    // __shot-e2ee：on（默认）/ off / locked。
    cmd_remote_sync_e2ee_status: () => {
      const mode = localStorage.getItem("__shot-e2ee") ?? "on";
      if (mode === "off") return { remote: "off", unlocked: false, mismatch: false, sealed: false, error: null };
      if (mode === "locked") return { remote: "on", unlocked: false, mismatch: false, sealed: false, error: null };
      return { remote: "on", unlocked: true, mismatch: false, sealed: true, error: null };
    },
    cmd_remote_sync_e2ee_enable: () => null,
    cmd_remote_sync_set_llm: () => null,
    cmd_remote_sync_e2ee_unlock: () => null,
    cmd_remote_sync_e2ee_change: () => null,
    cmd_lan_share_status: () => ({ supported: true, enabled: true, running: true, port: 47321, addresses: ["192.168.1.5"], error: null }),
    cmd_lan_stream_url: ({ videoId }) => (localStorage.getItem("__shot-lan") === "1" ? mediaUrl(videoId) : null),
    cmd_remote_stream_problem: () => localStorage.getItem("__shot-stream-problem"),
    cmd_remote_sync_media_size: () => (localStorage.getItem("__shot-online-lecture") === "1" ? null : 734 * 1024 * 1024),
    cmd_webdav_stream_url: ({ videoId }) => (localStorage.getItem("__shot-drive") === "1" ? mediaUrl(videoId) : null),
    cmd_webdav_sources: () => [
      { id: "sync", kind: "webdav", name: "", url: "https://dav.jianguoyun.com/dav/", user: "me@example.com", hasPassword: true, isSync: true },
      { id: "nas", kind: "webdav", name: "家里的 OpenList", url: "http://192.168.1.5:5244/dav/", user: "admin", hasPassword: true, isSync: false },
      { id: "q", kind: "quark", name: "", url: "quark://", user: "", hasPassword: true, isSync: false },
    ],
    cmd_webdav_browse: ({ path }) => {
      const dir = (name, p) => ({ name, path: p, isDir: true, size: null, isVideo: false, url: "" });
      const file = (name, size, isVideo = true) => ({ name, path: `${path}${name}`, isDir: false, size: size * 1024 * 1024, isVideo, url: `http://192.168.1.5:5244/dav/${encodeURI(path + name)}` });
      if (!path) return [dir("百度网盘", "百度网盘/"), dir("夸克", "夸克/"), dir("阿里云盘", "阿里云盘/")];
      if (path === "百度网盘/") return [dir("2027 申论系统班", "百度网盘/2027 申论系统班/"), dir("行测资料分析", "百度网盘/行测资料分析/")];
      return [
        dir("讲义", `${path}讲义/`),
        file("第01讲 概括题的作答逻辑.mp4", 412),
        file("第02讲 归纳概括的要点提取.mp4", 389),
        file("第03讲 综合分析：解释型题目.mp4", 455),
        file("第04讲 综合分析：评价型题目.mp4", 431),
        file("第10讲 大作文的结构与论证.mp4", 528),
        file("课程说明.pdf", 2, false),
      ];
    },
    // __shot-downloads 时再排两个等着处理的视频（同时最多处理 1 个），看排队名次和「优先处理」。
    cmd_list_processing_videos: () =>
      ["1", "failed"].includes(localStorage.getItem("__shot-downloads")) ? [videos[6], videos[7], videos[8]] : [videos[6]],
    cmd_ai_usage_summary: () => {
      const row = (key, name, cost, calls = 6, prompt = 182_000, cached = 141_000, out = 9_800) => ({
        key, name, calls, promptTokens: prompt, cachedTokens: cached, completionTokens: out, costUsd: cost, unpricedCalls: 0,
      });
      return {
        sinceMs: now - 30 * 86_400_000,
        total: row("", null, 0.86, 214, 3_960_000, 3_020_000, 241_000),
        byLabel: [row("correction", null, 0.31, 96), row("notes", null, 0.18, 22), row("quiz", null, 0.14, 24), row("chapters", null, 0.09, 22), row("summary", null, 0.07, 22), row("mindmap", null, 0.05, 22), row("assistant", null, 0.02, 6)],
        byCourse: [row("c1", "机器学习导论", 0.71, 170), row("c2", "线性代数的本质", 0.13, 38), row("", null, 0.02, 6)],
        byModel: [row("deepseek-flash", null, 0.86, 214)],
        monthCostUsd: 0.86,
        budgetUsd: 5,
      };
    },
    cmd_provider_balances: () => [
      {
        vendor: "deepseek",
        profileName: "DeepSeek",
        isAvailable: true,
        balances: [{ currency: "CNY", total: "86.40", granted: "10.00", toppedUp: "76.40" }],
        error: null,
      },
      {
        vendor: "moonshot",
        profileName: "Moonshot Kimi",
        isAvailable: true,
        balances: [{ currency: "CNY", total: "23.15", granted: "15.00", toppedUp: "8.15" }],
        error: null,
      },
      ...(localStorage.getItem("__shot-workbuddy") === "1"
        ? [
            {
              vendor: "workbuddy",
              profileName: "WorkBuddy 积分（非官方）",
              isAvailable: true,
              balances: [{ currency: "credits", total: "1834.50", granted: null, toppedUp: null }],
              error: null,
            },
          ]
        : []),
    ],
    cmd_video_ai_usage: () => ({ key: "", name: null, calls: 31, promptTokens: 612_000, cachedTokens: 488_000, completionTokens: 41_000, costUsd: 0.093, unpricedCalls: 0 }),
    cmd_list_recent_processed_videos: () =>
      [videos[2], videos[1], videos[0]].map((video, i) => ({
        ...video,
        finished_at: now - [6, 95, 60 * 26][i] * 60_000,
      })),
    // 下载占位只在专门场景里打开，避免改动其他截图的基准。
    cmd_enqueue_downloads: ({ courseId, items }) =>
      items.map((item, i) => ({
        id: `q${i}`, batchId: "bq", courseId, url: item.url, title: item.title ?? null, status: "queued",
        downloaded: 0, total: null, speed: null, eta: null, retryHeight: null, subtitle: null, subtitleWait: null,
        error: null, videoId: null, attempt: 1,
      })),
    cmd_list_downloads: () => {
      try {
        // failed：一条登录失效、一条网断了，看失败原因和「AI 修复」。
        if (localStorage.getItem("__shot-downloads") === "failed")
          return [
            {
              id: "d1", batchId: "b1", courseId: "c1", url: "https://www.bilibili.com/video/BV1xx411c7mD",
              title: "10 强化学习入门.mp4", status: "failed", downloaded: 42, total: 100,
              speed: null, eta: null, message: null, error: "HTTP Error 412: Precondition Failed", videoId: null, attempt: 1,
            },
            {
              id: "d2", batchId: "b1", courseId: "c1", url: "https://example.com/lecture11.mp4",
              title: "11 生成模型与变分推断.mp4", status: "failed", downloaded: 0, total: null,
              speed: null, eta: null, message: null, error: "connection reset by peer", videoId: null, attempt: 1,
            },
          ];
        if (localStorage.getItem("__shot-downloads") !== "1") return [];
      } catch {
        return [];
      }
      return [
        {
          id: "d1", batchId: "b1", courseId: "c1", url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "10 强化学习入门.mp4", status: "downloading", downloaded: 42, total: 100,
          speed: 3.1 * 1024 ** 2, eta: 32, message: null, error: null, videoId: null, attempt: 1,
        },
        {
          id: "d2", batchId: "b1", courseId: "c1", url: "https://www.bilibili.com/video/BV1yy411c7mE",
          title: "11 生成模型与变分推断.mp4", status: "queued", downloaded: 0, total: null,
          speed: null, eta: null, message: null, error: null, videoId: null, attempt: 1,
        },
      ];
    },
    cmd_list_jobs: ({ videoId }) =>
      videoId === "v8" && localStorage.getItem("__shot-downloads") === "failed"
        ? ["crop", "audio", "asr", "slides"].map((stage, i) => ({
            id: `v8-j${i}`,
            video_id: "v8",
            stage,
            status: i < 2 ? "done" : i === 2 ? "failed" : "pending",
            progress: i < 2 ? 1 : 0,
            message: i === 2 ? "语音识别服务返回 401：Key 无效或已过期" : null,
            created_at: now,
            updated_at: now,
          }))
        : videoId === "v8" || videoId === "v9"
        ? ["crop", "audio", "asr", "slides", "slides_ocr", "chapters", "summary", "notes", "quiz", "mindmap"].map(
            (stage, i) => ({
              id: `${videoId}-j${i}`,
              video_id: videoId,
              stage,
              status: "pending",
              progress: 0,
              message: i === 0 ? `排队等待处理：第 ${videoId === "v8" ? 1 : 2} 位（同时最多 1 个视频）` : null,
              created_at: now,
              updated_at: now,
            }),
          )
        : videoId === "v7"
        ? // 和后端一样，开始处理时十个阶段都登记好：前两步做完，识别跑到一半，后面排着。
          ["crop", "audio", "asr", "slides", "slides_ocr", "chapters", "summary", "notes", "quiz", "mindmap"].map(
            (stage, i) => ({
              id: `j${i}`,
              video_id: "v7",
              stage,
              status: i < 2 ? "done" : i === 2 ? "running" : "pending",
              progress: i < 2 ? 1 : i === 2 ? 0.46 : 0,
              message:
                i === 2
                  ? localStorage.getItem("__shot-local-asr") === "1"
                    ? "本地识别中（sensevoice，zh）"
                    : "语音识别中"
                  : null,
              created_at: now,
              updated_at: now,
            }),
          )
        : [],
    cmd_list_transcripts: ({ videoId } = {}) => (videoId === "b1" ? textbookTranscript : transcript),
    // 从画面读字幕：报一次「认字」进度后一直读着（截进度条用）。
    cmd_extract_hard_subtitles: ({ videoId }) => {
      setTimeout(() => window.__emit(`hardsub:${videoId}`, { phase: "read", done: 128, total: 412 }), 50);
      return new Promise(() => {});
    },
    cmd_cancel_hard_subtitles: () => null,
    cmd_translate_transcript: () => ({ translated: 412, polished: 9, termsAdded: 14 }),
    cmd_get_glossary: ({ lang }) => ({
      courseId: "c1",
      lang,
      terms: [
        { source: "gradient descent", target: "梯度下降", origin: "ai" },
        { source: "learning rate", target: "学习率", origin: "ai" },
        { source: "loss function", target: "损失函数", origin: "user" },
        { source: "stochastic gradient descent", target: "随机梯度下降", origin: "ai" },
        { source: "mini-batch", target: "小批量", origin: "ai" },
        { source: "momentum", target: "动量", origin: "user" },
        { source: "Andrew Ng", target: "吴恩达", origin: "ai" },
      ],
    }),
    cmd_save_glossary: ({ lang, terms }) => ({ courseId: "c1", lang, terms }),
    cmd_slide_formula_status: () => ({ enabled: true, model: "gpt-4o", vision: true }),
    cmd_get_chapters: ({ videoId } = {}) => (videoId === "b1" ? textbookChapters : chapters),
    cmd_parse_document: () => epubDraft,
    // —— 诊断信息：格式照后端 diagnostics/report.rs ——
    cmd_log_client_errors: () => null,
    cmd_diagnostics_report: () => diagnosticsReport,
    cmd_save_diagnostics: ({ dest }) => dest ?? "/data/exports/CoursePilot 诊断信息.txt",
    cmd_document_file: async () => {
      const response = await fetch("/__shot/textbook.pdf");
      if (!response.ok) throw "这台设备上没有这份教材的原文件";
      return response.arrayBuffer();
    },
    cmd_read_document_file: async () => {
      const response = await fetch("/__shot/textbook.pdf");
      if (!response.ok) throw "找不到文件";
      return response.arrayBuffer();
    },
    cmd_get_summary: ({ videoId } = {}) => (videoId === "b1" ? textbookSummary : summary),
    // __shot-long-notes：把笔记重复十遍，看分页记号。
    // __shot-note-diagram：笔记末尾接一张从助手存进来的示意图。
    // __shot-note-code：1 是几块能跑的代码（code-along），plot 是用 pandas、matplotlib 的一块（code-plot）。
    cmd_get_notes: ({ videoId } = {}) =>
      videoId === "b1"
        ? textbookNotes
        : localStorage.getItem("__shot-long-notes") === "1"
        ? longNotes
        : localStorage.getItem("__shot-note-links") === "1"
          ? notes + "\n\n## 接着看\n\n后期步子要变小，见 [[学习率衰减]]；正则化怎么调学习率，在 [[05 过拟合、正则化与偏差方差.mp4]] 里。"
        : localStorage.getItem("__shot-note-code") === "1"
          ? noteCode
        : localStorage.getItem("__shot-note-code") === "plot"
          ? notePlot
        : localStorage.getItem("__shot-note-diagram") === "1"
          ? notes + "\n\n```diagram\n{\"kind\": \"flow\", \"title\": \"一轮训练\", \"nodes\": [{\"id\": \"init\", \"label\": \"随机初始化参数\"}, {\"id\": \"fwd\", \"label\": \"前向计算损失\"}, {\"id\": \"grad\", \"label\": \"反向求梯度\"}, {\"id\": \"upd\", \"label\": \"沿负梯度更新参数\"}, {\"id\": \"done\", \"label\": \"损失不再下降，停\"}], \"edges\": [{\"from\": \"init\", \"to\": \"fwd\"}, {\"from\": \"fwd\", \"to\": \"grad\"}, {\"from\": \"grad\", \"to\": \"upd\", \"label\": \"乘学习率\"}, {\"from\": \"upd\", \"to\": \"fwd\", \"label\": \"没收敛\"}, {\"from\": \"upd\", \"to\": \"done\", \"label\": \"收敛\"}]}\n```"
          : notes,
    cmd_list_note_versions: () => [
      { id: "h:3", source: "history", edited_at: now - 25 * 60_000, captured_at: now - 20 * 60_000, content: notes.replace("> 一句话", "> 草稿：一句话") },
      { id: "h:2", source: "history", edited_at: now - 3 * 3_600_000, captured_at: now - 2 * 3_600_000, content: "# 梯度下降笔记\n\n## 核心思想\n\n沿负梯度方向迭代更新参数。[00:15]" },
      { id: "b:courseai-startup-20261013.db", source: "backup", edited_at: now - 2 * 86_400_000, captured_at: now - 86_400_000, content: "# 梯度下降\n\n- 学习率：步子迈多大\n- 小批量：用部分样本估计梯度" },
    ],
    cmd_save_note_image: ({ dataBase64 }) => {
      const id = `img${noteImages.size + 1}`;
      noteImages.set(id, Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0)));
      return { id, src: `note-image:${id}` };
    },
    cmd_read_note_image: ({ id }) =>
      id === "frame1" ? cover("v3") : (noteImages.get(id) ?? Promise.reject(`not found: note image ${id}`)),
    // 截取画面：拿封面当作那一帧。
    cmd_capture_frame: ({ videoId, atMs }) => ({ id: 1, video_id: videoId, image_path: `/shots/${atMs}.jpg`, at_ms: atMs, created_at: now }),
    cmd_read_slide_image: ({ videoId, imagePath }) =>
      window.__mockLectureSlides && /^lecture-slide-\d+\.png$/.test(imagePath)
        ? fetch(window.__mockLectureSlides.base + imagePath).then((r) => r.arrayBuffer())
        : cover(videoId),
    // 换成课件视频时，这一刻的画面就是那页课件。
    cmd_capture_frame_image: ({ videoId, atMs }) => {
      const { slides = [], base } = window.__mockLectureSlides ?? {};
      const slide = slides.find((one) => one.startMs <= atMs && atMs < one.endMs);
      return slide ? fetch(base + slide.imagePath).then((r) => r.arrayBuffer()) : cover(videoId);
    },
    // __shot-quiz：两套题（最初的一套 + 考理解），覆盖单选、多选、判断、填空、改错、简答；考理解的题标了推理（诊断）。
    // __shot-code-quiz：一套编程题，Python 一道、SQL 一道。
    cmd_get_quiz: () =>
      localStorage.getItem("__shot-code-quiz") === "1"
        ? JSON.stringify(codeQuiz)
        : localStorage.getItem("__shot-quiz") === "1"
        ? JSON.stringify([
            { type: "judge", stem: "梯度下降每一步都沿负梯度方向更新参数。", answer: true, explanation: "讲稿：沿着负梯度的方向走一小步。", ref_ms: 180000 },
            {
              type: "single", set_id: "s2", style: "reason", skill: "diagnose", set_at: now - 3_600_000,
              stem: "训练一个房价模型时，损失曲线前几轮大幅上下跳动、始终降不下去。最可能的原因和处理是：",
              options: ["数据量太少，应该先多收集数据", "学习率过大，在谷底两侧来回越过，应调小学习率", "模型太简单，应该加深网络", "迭代轮数不够，应该多训练几轮"],
              answer: "学习率过大，在谷底两侧来回越过，应调小学习率",
              option_notes: ["错：数据少会过拟合，但不会让损失上下跳动", "对：步长太大会越过最低点，在两侧来回震荡", "错：模型简单是欠拟合，损失会降得慢而不是来回跳", "错：震荡时多训练也降不下去，问题在步长"],
              explanation: "依据：07:10 老师讲学习率过大会在谷底两侧震荡。", ref_ms: 430000,
            },
            {
              type: "multi", set_id: "s2", style: "reason", set_at: now - 3_600_000,
              stem: "下面哪些做法能缓解上题的震荡？",
              options: ["把学习率调小", "使用学习率衰减", "增大批量大小", "把学习率调大"],
              answer: ["把学习率调小", "使用学习率衰减", "增大批量大小"],
              option_notes: ["对：直接缩小步长", "对：先大步后小步，后期稳定", "对：梯度估计更稳，抖动更小", "错：步长更大只会震荡得更厉害"],
              explanation: "依据：08:20 学习率与批量的讨论。", ref_ms: 500000,
            },
            {
              type: "fill", set_id: "s2", style: "reason", set_at: now - 3_600_000,
              stem: "参数更新公式是 θ ← θ − ____ · ∇L，其中这个系数叫作 ____。",
              answer: "η / eta / α | 学习率 / 步长",
              explanation: "依据：03:00 更新公式。", ref_ms: 180000,
            },
            {
              type: "fill", set_id: "s2", style: "reason", set_at: now - 3_600_000,
              stem: "学习率 η = 0.1、梯度为 4 时，参数这一步变化多少？____",
              answer: "0.4 / 2/5",
              explanation: "依据：03:00 步长 = 学习率 × 梯度。", ref_ms: 180000,
            },
            {
              type: "correct", set_id: "s2", style: "reason", set_at: now - 3_600_000,
              stem: "学习率越大，梯度下降收敛得越快。",
              answer: "学习率过大反而会震荡甚至发散；学习率太小才是收敛慢。",
              key_points: ["指出「越大越快」是错的", "说出过大会震荡或发散"],
              explanation: "依据：07:10。", ref_ms: 430000,
            },
            {
              type: "short", set_id: "s2", style: "reason", set_at: now - 3_600_000,
              stem: "为什么特征尺度差别很大时，梯度下降会走「之」字形？",
              answer: "各方向曲率差别大，等高线呈细长椭圆，梯度方向偏向陡的一侧，来回折返。",
              key_points: ["等高线细长", "梯度方向不指向最低点"], ref_ms: 610000,
            },
          ])
        : null,
    cmd_get_quiz_course_rules: () => "多出需要计算的题；题干用中文",
    cmd_grade_quiz_answer: (args) =>
      args?.photo
        ? {
            verdict: "partial",
            feedback: "细长的椭圆等高线和「梯度不指向最低点」都说到了；还差一句为什么会来回折返。",
            missed: ["梯度偏向陡的方向，每步越过谷底再折回来"],
            read: "特征尺度差很大 → 等高线是细长的椭圆\n梯度 ⊥ 等高线，不指向最低点\n所以一步步走成「之」字形",
          }
        : args?.answer?.includes("便宜")
          ? { verdict: "correct", feedback: "两点都说到了：每步便宜所以走得多，噪声还能帮着跳出鞍点。", missed: [] }
          : { verdict: "partial", feedback: "错处找对了：不是越大越快。但还要说出过大会怎样。", missed: ["学习率过大会震荡甚至发散"] },
    cmd_get_mindmap: () => mindmap,
    cmd_save_mindmap: () => null,
    // 设置 → 知识库 / Obsidian：已启用、已存 Key 的推荐预设。
    cmd_get_obsidian_config: () => ({
      enabled: true,
      preset: "local_rest_api",
      transport: "http",
      url: "http://127.0.0.1:27123/mcp/",
      write_enabled: true,
      write_path_prefix: "CoursePilot",
      tls_skip_verify: true,
      allow_custom_host: false,
      note_path_template: "CoursePilot/{course}/{title}.md",
      use_in_answers: false,
      daily_log_enabled: false,
      daily_note_template: "{date}.md",
      vault_dir: "/Users/demo/Documents/我的知识库",
      attachment_dir: "CoursePilot/附件",
      has_token: true,
    }),
    // 笔记双向同步：__shot-obsidian-changed 时 Obsidian 那一节改过（两边都改过）。
    cmd_obsidian_note_sync_status: () =>
      localStorage.getItem("__shot-obsidian-changed") === "1"
        ? {
            linked: true,
            path: "CoursePilot/机器学习导论/03 梯度下降的直觉.md",
            obsidian_changed: true,
            local_changed: true,
            obsidian_markdown:
              "# 梯度下降笔记\n\n## 核心思想\n\n沿**负梯度**方向迭代更新参数，直到损失不再明显下降。[02:15]\n\n> 在 Obsidian 里补了一句：梯度为零的地方不一定是最低点。\n\n## 学习率\n\n- 太大：在谷底两侧来回震荡，甚至发散 [06:30]\n- 太小：收敛很慢\n- 实践：常用**学习率衰减** [09:45]",
            missing: false,
          }
        : { linked: false, path: null, obsidian_changed: false, local_changed: false, obsidian_markdown: null, missing: false },
    cmd_obsidian_note_mark_synced: () => null,
    cmd_obsidian_status: () => ({ state: "online", server: "Local REST API" }),
    cmd_ai_prompt_templates: () => [
      { id: "chapters", default_prompt: "通读整篇字幕，按讲解主题的自然切换把视频划分为 4-8 个章节。输出 JSON 数组。" },
      { id: "summary", default_prompt: "为这段课程视频写一份整体摘要：先用 2-3 句话概括主旨，再用「## 核心要点」列出 4-8 条带 [mm:ss] 的知识点。" },
      { id: "notes", default_prompt: "写给「课后复习 + 考前速查」的人看：只写视频真讲过的内容，每条附 [mm:ss]，结尾写速查表。" },
      { id: "mindmap", default_prompt: "把视频知识结构整理成层级脑图（Markdown 大纲）：一个 # 根节点，## 是主要模块，- 列表展开知识点，叶子节点附 [mm:ss]。" },
      { id: "highlights", default_prompt: "找出可以快放或跳过、又不影响学懂的「水分段」，输出 JSON 数组。" },
      { id: "quiz_recall", default_prompt: "风格：记忆巩固。考定义、结论、条件和步骤的准确理解。输出 JSON 数组。" },
      { id: "quiz_apply", default_prompt: "风格：理解应用。题干设置课上没出现过的新情境，用课上的原理判断。输出 JSON 数组。" },
      { id: "quiz_correct", default_prompt: "风格：找错改错。题干只含一处错误，要求指出并改正。输出 JSON 数组。" },
      { id: "quiz_contrast", default_prompt: "风格：易混辨析。围绕容易混淆的概念、条件或方法出题。输出 JSON 数组。" },
    ],
    cmd_stale_ai_artifacts: () => [],
    // `pnpm shots --lecture-video`：示例课换成那段课件视频时，课件面板也有这四页。
    cmd_get_slides: ({ videoId }) =>
      (window.__mockLectureSlides?.slides ?? []).map((slide, k) => ({
        id: k + 1,
        video_id: videoId,
        image_path: slide.imagePath,
        composed_path: null,
        start_ms: slide.startMs,
        end_ms: slide.endMs,
        page_no: k, // 库里从 0 数，界面写 P1
        ocr_text: slide.ocrText,
        deck_page: null,
      })),
    // 从别的设备同步来、图还没到的课件（场景 slides-synced）：默认还没人传过。
    cmd_ensure_slide_images: ({ videoId }) => {
      window.__lastSlidesVideo = videoId;
      return window.__mockSlideImages?.() ?? { total: 4, missing: 4, cloud: "notUploaded", captureError: null };
    },
    // 课件面板：没导入过 PPT。场景 slides-pptx 换成导入过的样子。
    cmd_slide_deck_status: () => window.__mockSlideDeck ?? null,
    cmd_get_screenshots: () => [],
    // 课件手写批注：存在页面里，场景 slide-ink 刷新前放进 sessionStorage 带过去。
    cmd_list_slide_ink: ({ videoId }) => [...slideInk.values()].filter((ink) => ink.video_id === videoId),
    cmd_slide_ink_marks: ({ videoId }) =>
      [...slideInk.values()].filter((ink) => ink.video_id === videoId && ink.strokes.length).map((ink) => ink.at_ms),
    cmd_save_slide_ink: ({ change: { added, erased, ...place } }) => {
      const strokes = (slideInk.get(place.id)?.strokes ?? []).filter((stroke) => !erased.includes(stroke.id));
      slideInk.set(place.id, { ...place, strokes: [...strokes, ...added] });
      return null;
    },
    cmd_read_handwriting: () => "步长 $\\eta$ 太大会来回跳",
    cmd_board_note: ({ atMs }) => ({
      lines: ["随机梯度下降：每步只用一个小批量估计梯度", "$w \\leftarrow w - \\eta\\, \\nabla L_{B}(w)$", "噪声换速度，噪声还能帮着跳出浅坑"],
      speech: ["随机梯度下降每一步只拿一小批数据来估计梯度", "w 减去学习率乘这一小批上的梯度", "用一点噪声换来速度，噪声还能帮着跳出浅坑"],
      start_ms: Math.max(0, atMs - 75_000),
      end_ms: atMs + 8_000,
    }),
    cmd_board_discussion: ({ atMs }) => ({
      topic: "小批量梯度下降",
      turns: [
        { speaker: "asker", text: "为什么不每次都用全部数据算梯度？", say: "为什么不每次都用全部数据算梯度" },
        { speaker: "teacher", text: "数据太多时一步要算很久，小批量一步快得多。", say: "数据太多时一步要算很久，小批量一步快得多" },
        { speaker: "doubter", text: "那小批量算出来的梯度就是错的吧？", say: "那小批量算出来的梯度就是错的吧" },
        { speaker: "teacher", text: "不是错，是带噪声的估计：平均下来方向和 $\\nabla L$ 一致。", say: "不是错，是带噪声的估计，平均下来方向和整体梯度一致" },
        { speaker: "teacher", text: "所以随机梯度下降是用一点噪声换速度。", say: "所以随机梯度下降是用一点噪声换速度" },
      ],
      start_ms: Math.max(0, atMs - 75_000),
      end_ms: atMs + 8_000,
    }),
    cmd_list_clips: ({ videoId }) => [
      { id: 1, video_id: videoId, start_ms: 250_000, end_ms: 300_000, note: "学习率的直观解释", created_at: now - DAY },
      { id: 2, video_id: videoId, start_ms: 660_000, end_ms: 700_000, note: "", created_at: now - DAY },
    ],
    cmd_video_skips: () => [],
    cmd_video_codec: () => localStorage.getItem("__shot-codec"),
    // 「更多 → 评论」：两条热评，第一条底下有楼中楼（还有一层「回复 @谁」）、折着两条。
    cmd_get_comments: () => {
      // __shot-crash：给回一个不是评论的东西，看「这块界面出错了」长什么样。
      if (localStorage.getItem("__shot-crash") === "1") return { comments: [null], emotes: [] };
      const at = (days) => Math.floor((now - days * DAY) / 1000);
      const row = (rpid, author, text, like, days, extra = {}) => ({
        rpid, author, text, like_count: like, ctime: at(days), parent_rpid: null, reply_count: 0,
        direct_parent_rpid: null, avatar: null, ...extra,
      });
      return {
        emotes: [],
        comments: [
          row("1", "小满同学", "17 分那个下山的比喻太妙了，看了三遍才反应过来梯度是「最陡的上坡」，所以要取负号。", 1284, 40, { reply_count: 5 }),
          row("2", "不想早八", "老师讲得很清楚！建议配着课件第 6 页一起看。", 326, 32),
          row("3", "Lin_2003", "学习率那段有没有推荐的调参顺序？", 57, 20),
          row("11", "阿澈", "同感，第一遍以为梯度就是往下走的方向。", 88, 39, { parent_rpid: "1" }),
          row("12", "小满同学", "对，我也是被这个绕晕的。", 21, 39, { parent_rpid: "1", direct_parent_rpid: "11" }),
          row("13", "课代表", "补充：沿负梯度走只保证局部下降最快，不保证到全局最低点。", 64, 38, { parent_rpid: "1" }),
          row("14", "木子", "收藏了，期末再看。", 3, 30, { parent_rpid: "1" }),
          row("15", "momo", "感谢楼主。", 1, 28, { parent_rpid: "1" }),
        ],
      };
    },
    cmd_search_transcript: ({ scope, query }) => {
      const hit = (index, start_ms, text, extra = {}) => ({ index, start_ms, end_ms: start_ms + 8000, text, ...extra });
      const from = scope === "video" ? {} : { video_id: "v3", video_title: "03 梯度下降的直觉.mp4" };
      return {
        citations: [
          hit(1, 252_000, `${query}决定每一步迈多大：太大会来回震荡，太小又走得很慢。`, from),
          hit(2, 431_000, `所以一般先从 0.01 试起，看损失曲线再调${query}。`, from),
          hit(3, 660_000, `随机梯度下降里，${query}往往要随训练慢慢变小。`, scope === "video" ? {} : { video_id: "v2", video_title: "02 线性回归.mp4" }),
        ],
        related: false,
        truncated: true,
      };
    },
    // B 站在线学习：__shot-bili-online 时这门课以前存过两个链接，还没整理成讲次；
    // __shot-online-merge 时第 3 讲（下载过的 B 站视频）在线学习时记过两条笔记。
    cmd_online_study_list: ({ courseId }) => {
      const row = (bv, p, title, startMs, notes, i) => ({
        id: `${courseId}:${bv}:${p}`, course_id: courseId,
        url: `https://www.bilibili.com/video/${bv}${p > 1 ? `?p=${p}` : ""}`,
        title, start_ms: startMs, notes, created_at: i, updated_at: i,
      });
      const rows = [];
      if (localStorage.getItem("__shot-bili-online") === "1") {
        rows.push(
          row("BV1xx411c7mD", 2, "组合体三视图", 30000, [
            { ms: 95000, text: "先找主视图的方向：反映形体特征最多的那一面。" },
            { ms: 430000, text: "长对正、高平齐、宽相等，俯视图和左视图的宽要用 45° 线对齐。" },
            { ms: 3725000, text: "虚线表示看不见的轮廓，别漏画。" },
          ], 1),
          row("BV1GJ411x7h7", 1, "截交线与相贯线", null, [], 2),
        );
      }
      if (localStorage.getItem("__shot-online-merge") === "1") {
        rows.push(row("BV1Et411j72N", 1, "梯度下降的直觉", null, [
          { ms: 190000, text: "梯度是函数增长最快的方向，所以沿负梯度走。" },
          { ms: 430000, text: "学习率太大会来回震荡，先从 0.01 试。" },
        ], 3));
      }
      return rows;
    },
    cmd_online_study_search: () => [],
    // 在应用自己的播放器里放在线讲次：场景给了 window.__mockStream（清单 + 各路文件的地址）就放那一份，
    // 没给就是没要到，换成 B 站的外链播放器。
    cmd_online_stream: () => {
      if (!window.__mockStream) throw "B 站拦下了这次请求（HTTP 412 风控，短时间请求太多或网络环境被限制）：过一会儿再试，或在设置里配上登录的 cookies";
      return window.__mockStream.stream;
    },
    cmd_online_stream_bytes: async ({ track, start, end }) => {
      if (window.__mockStream.down) throw "从 upos-sz-mirrorcos.bilivideo.com 取视频没成功（连接超时）";
      const res = await fetch(window.__mockStream.urls[track], { headers: { Range: `bytes=${start}-${end}` } });
      return res.arrayBuffer();
    },
    // 存到本机：点了走到一半停住（存着的样子）；__shot-offline 是 1 就是已经存好了。
    cmd_online_offline_list: () =>
      localStorage.getItem("__shot-offline") === "1" ? [{ videoId: videos[2].id, bytes: 226_492_416, complete: true }] : [],
    cmd_online_offline_save: ({ videoId }) => {
      setTimeout(() => window.__emit("online-offline:progress", { videoId, done: 37_748_736, total: 226_492_416 }), 50);
      return new Promise(() => {});
    },
    cmd_probe_bilibili: () => ({
      title: "组合体三视图",
      qualities: [1080, 720, 480],
      tracks: [{ lang: "ai-zh", name: "中文（自动生成）", auto: true }],
    }),
    cmd_bilibili_login_state: () => true,
    // 在线学习里导入：__shot-lecture-status 指定结果（needLogin / noSubtitle / manyParts / exists），默认建好。
    cmd_create_online_lecture: () => {
      const status = localStorage.getItem("__shot-lecture-status") || "created";
      const missing = { manyParts: 31, exists: 28 }[status] ?? 0;
      return {
        status,
        video: status === "created" || status === "exists" ? videos[2] : null,
        partCount: missing ? 31 : 1,
        missingParts: Array.from({ length: missing }, (_, i) => ({ part: 32 - missing + i, title: `第 ${32 - missing + i} 讲` })),
      };
    },
    cmd_online_study_generate: () => "三视图的对应关系\n主视图和俯视图长对正，主视图和左视图高平齐，俯视图和左视图宽相等。\n\n易错：左视图的宽要用 45° 线从俯视图引过去。",
    cmd_fill_equivalent: ({ given }) => given.map(() => false),
    // 手动导入的预览：截图只看对话框长什么样，按「答案：」粗数题数，没有答案的那块报一处。
    cmd_preview_quiz_import: ({ text }) => {
      const blocks = text.split(/\n(?=\d+[.、])/).filter((one) => one.trim());
      const questions = [];
      const problems = [];
      let line = 1;
      for (const block of blocks) {
        const stem = block.split("\n")[0].replace(/^\d+[.、]\s*/, "");
        const options = block.match(/^[A-D][.．]/m) ? ["甲", "乙"] : undefined;
        if (/答案[：:]/.test(block)) {
          const type = options ? (/答案[：:]\s*[A-D]{2,}/.test(block) ? "multi" : "single") : /答案[：:]\s*[对错√×]/.test(block) ? "judge" : /__/.test(stem) ? "fill" : "short";
          questions.push({ type, stem, options, answer: options ? "甲" : "x" });
        } else problems.push({ line, message: "没找到「答案：」" });
        line += block.split("\n").length;
      }
      return { questions, problems };
    },
    cmd_preview_card_import: ({ text }) => ({
      cards: text.split("\n").filter((one) => one.includes("::")).map((one) => ({ front: one.split("::")[0], back: one.split("::")[1] })),
      problems: [],
    }),
    cmd_import_quiz: () => ({ added: 0, skipped: 0, problems: [] }),
    cmd_import_cards: ({ text }) => ({ added: text.split("\n").filter((one) => one.includes("::")).length, skipped: 0, problems: [] }),
    // B 站收藏夹：已登录。101 是几个视频（含一个多 P）；102 几十个，列表要能滚；
    // 103 两百多个，走虚拟列表——外层没有确定高度时它会塌成一条空框。
    cmd_has_bilibili_cookies: () => localStorage.getItem("__shot-bili-logout") !== "1",
    cmd_bilibili_qr_start: () => ({
      qrcodeKey: "k", expiresInSecs: 180,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29" shape-rendering="crispEdges"><rect width="29" height="29" fill="#fff"/>${Array.from(
        { length: 21 * 21 },
        (_, i) => ((i * 7919) % 13 < 6 ? `<rect x="${4 + (i % 21)}" y="${4 + Math.floor(i / 21)}" width="1" height="1"/>` : ""),
      ).join("")}</svg>`,
    }),
    cmd_bilibili_qr_poll: () => "waiting",
    // 链接里带 bad 的当作读不出来，拍失败和「AI 修复」那几行。
    cmd_probe_playlist: async ({ url }) => {
      if (/bad/.test(url)) throw "yt-dlp 退出：HTTP Error 412: Precondition Failed";
      return {
      title: "吴恩达机器学习（中英字幕）",
      episodes: ["什么是机器学习", "监督学习与非监督学习", "单变量线性回归", "梯度下降的直觉", "多元线性回归"].map((title, i) => ({
        url: `https://www.bilibili.com/video/BV1Et411j72N?p=${i + 1}`, title, duration_ms: 600_000 + i * 97_000,
      })),
      };
    },
    // 考纲里课上没讲的，在 B 站搜几个来补。
    cmd_search_bilibili: ({ query }) => [
      { title: "牛顿法求极值：从泰勒展开到迭代公式，一步一步推给你看【最优化方法】", url: "https://www.bilibili.com/video/BV1xx411c7mD", uploader: "一只推公式的猫", duration_secs: 1247 },
      { title: "牛顿法和拟牛顿法", url: "https://www.bilibili.com/video/BV1GJ411x7h7", uploader: "数值分析老王", duration_secs: 2532 },
      { title: `${query} 期末速成`, url: "https://www.bilibili.com/video/BV1Ks411r7Wq", uploader: "学长带你过", duration_secs: 5410 },
    ],
    cmd_list_bilibili_favorites: () => [
      { id: "101", title: "机械制图", media_count: 4, is_private: false },
      { id: "102", title: "稍后再看的公开课", media_count: 60, is_private: true },
      { id: "103", title: "默认收藏夹", media_count: 248, is_private: false },
    ],
    cmd_start_bilibili_favorite_probe: ({ mediaId, requestId }) => {
      const few = [
        { bvid: "BV1xx411c7mD", url: "https://www.bilibili.com/video/BV1xx411c7mD", title: "组合体三视图", uploader: "制图老王", duration_ms: 1_520_000, page_count: 3, fav_time: null },
        { bvid: "BV1GJ411x7h7", url: "https://www.bilibili.com/video/BV1GJ411x7h7", title: "截交线与相贯线", uploader: "制图老王", duration_ms: 2_310_000, page_count: 1, fav_time: null },
        { bvid: "BV1Ks411r7Wq", url: "https://www.bilibili.com/video/BV1Ks411r7Wq", title: "轴测图的画法", uploader: "工图课代表", duration_ms: 1_180_000, page_count: 1, fav_time: null },
      ];
      const titles = [
        "资料分析速算技巧",
        "【申论】2026 国考申论概括归纳题怎么写才能拿高分：从审题、找点到合并同类项完整讲一遍",
        "结构化面试高频题：组织管理类",
        "Linear Algebra Lecture: Eigenvalues, Eigenvectors and Diagonalization of Symmetric Matrices",
      ];
      const many = (count) => Array.from({ length: count }, (_, i) => {
        const bvid = `BV1fav${String(i + 1).padStart(6, "0")}`;
        return {
          bvid,
          url: `https://www.bilibili.com/video/${bvid}`,
          title: `${i + 1}. ${titles[i % titles.length]}`,
          uploader: ["花生十三", "公考老周的备考日记", null][i % 3],
          duration_ms: 95_000 + i * 61_000,
          page_count: i % 17 === 3 ? 12 : 1,
          fav_time: null,
        };
      });
      const folder = {
        101: { title: "机械制图", total_count: 4, items: few, skipped_count: 1 },
        102: { title: "稍后再看的公开课", total_count: 60, items: many(60), skipped_count: 0 },
        103: { title: "默认收藏夹", total_count: 248, items: many(235), skipped_count: 11 },
      }[mediaId];
      setTimeout(() => window.__emit(`bilibili-favorite-probe:${requestId}`, {
        type: "done",
        info: { folder_id: mediaId, ...folder },
      }), 50);
      return null;
    },
    // 场景可在 __shot-settings 里放一组设置值（如本地识别选了哪个模型）。
    cmd_get_setting: ({ key }) => {
      try {
        const stored = JSON.parse(localStorage.getItem("__shot-settings") || "{}")[key];
        if (stored !== undefined) return stored;
      } catch {
        // 存储不可用：走下面的默认值
      }
      return null;
    },
    // 学习面板的考试倒数、课桌小黑板：机器学习导论 12 天后期中考试。
    cmd_exam_plans: () => {
      const day = new Date(now + 12 * DAY);
      const pad = (n) => String(n).padStart(2, "0");
      const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
      return [{ id: "e1", courseIds: twoCourses() ? ["c1", "c2"] : ["c1"], name: twoCourses() ? "AI 专业课考试" : "期中考试", date }];
    },
    cmd_save_exam_plan: ({ id, courseIds, name, date }) => ({ id: id ?? "e2", courseIds, name, date }),
    cmd_delete_exam_plan: () => null,
    // 考纲对照：默认期中考试已经对照好；localStorage 里 `__shot-syllabus` = none 时没导入，new 时导入了还没对照。
    cmd_syllabus_briefs: () => (syllabusStage() === "none" ? [] : [{ exam_plan_id: "e1", items: itemsOfExam().length }]),
    cmd_syllabus: ({ examPlanId }) => (examPlanId === "e1" && syllabusStage() !== "none" ? syllabusView() : null),
    cmd_preview_syllabus: ({ text }) => ({
      items: text.trim() ? syllabusItems.map(({ id, section, text: line, level }) => ({ id, section, text: line, level })) : [],
      skipped: text.trim() ? 3 : 0,
      truncated: false,
    }),
    cmd_save_syllabus: () => {
      localStorage.setItem("__shot-syllabus", "new");
      return null;
    },
    cmd_delete_syllabus: () => {
      localStorage.setItem("__shot-syllabus", "none");
      return null;
    },
    cmd_map_syllabus: async ({ examPlanId }) => {
      for (const done of [0, 5]) {
        setTimeout(() => window.__emit(`syllabus-map:${examPlanId}`, { done, total: syllabusItems.length }), 50 + done * 100);
      }
      await new Promise((resolve) => setTimeout(resolve, 2500));
      localStorage.setItem("__shot-syllabus", "mapped");
      return null;
    },
    cmd_cancel_map_syllabus: () => null,
    cmd_set_syllabus_match: ({ itemId, conceptIds, partial }) => {
      if (conceptIds) syllabusByHand.set(itemId, { concepts: conceptIds, partial });
      else syllabusByHand.delete(itemId);
      return null;
    },
    // 设置 → 接入其他 AI 工具（MCP）：开关只在这一会话里记着。
    cmd_mcp_status: () => mcpStatus(),
    cmd_mcp_set_enabled: ({ enabled }) => {
      mcpOn = enabled;
      return mcpStatus();
    },
    cmd_mcp_reset_token: () => mcpStatus(),
    cmd_has_secret: () => false,
    // 登录了 Hugging Face 就不算缺 Key（和后端 `cmd_has_api_key` 一样）。
    cmd_has_api_key: ({ profileId }) =>
      (profileId === "p6" && localStorage.getItem("__shot-hf") === "1") ||
      (profileId === "p1" && !!localStorage.getItem("__shot-rewrite")),
    // __shot-setup：第一次打开、还没配大模型，首次使用向导出现。
    // __shot-chatgpt：再配一份 ChatGPT 套餐（官方的「使用 ChatGPT 登录」），已登录；__shot-chatgpt-out 时还没登录。
    // __shot-workbuddy：再配一个 WorkBuddy 积分（非官方）的模型，已登录、今天还没签到。
    // __shot-qoder：再配 Qoder（还没登录）和 Trae（从本机客户端导入过）两份非官方积分通道。
    // __shot-hf：再配 Hugging Face（登录了 PRO 账号）和 OpenRouter（还没 Key，可以在浏览器里授权拿）。
    // __shot-local：再配一份本机小模型（选的轻档还没下载；标准档下好了、测过速）。
    cmd_get_llm_profiles: () =>
      localStorage.getItem("__shot-setup") === "1"
        ? []
        : [
            { id: "p1", name: "DeepSeek", kind: "openai", base_url: "https://api.deepseek.com", model: "deepseek-flash" },
            ...(localStorage.getItem("__shot-chatgpt") === "1"
              ? [{ id: "p5", name: "ChatGPT 套餐", kind: "openai", base_url: "https://chatgpt.com", model: "gpt-6.1-sol", key_required: false }]
              : []),
            ...(localStorage.getItem("__shot-workbuddy") === "1"
              ? [{ id: "p2", name: "WorkBuddy 积分（非官方）", kind: "openai", base_url: "https://copilot.tencent.com/v2", model: "deepseek-v4.1-flash", key_required: false }]
              : []),
            ...(localStorage.getItem("__shot-qoder") === "1"
              ? [
                  { id: "p3", name: "Qoder 积分（非官方）", kind: "openai", base_url: "https://qoder.com.cn", model: "auto", key_required: false },
                  { id: "p4", name: "Trae 积分（非官方）", kind: "openai", base_url: "https://www.trae.cn", model: "glm-5.2", key_required: false },
                ]
              : []),
            ...(localStorage.getItem("__shot-local") === "1"
              ? [{ id: "p8", name: "本机小模型", kind: "openai", base_url: "http://127.0.0.1/coursepilot-local", model: "local:qwen3.5-2b", key_required: false }]
              : []),
            ...(localStorage.getItem("__shot-hf") === "1"
              ? [
                  { id: "p6", name: "Hugging Face", kind: "openai", base_url: "https://router.huggingface.co/v1", model: "deepseek-ai/DeepSeek-V4.1-Flash" },
                  { id: "p7", name: "OpenRouter", kind: "openai", base_url: "https://openrouter.ai/api/v1", model: "openai/gpt-5.4-mini" },
                ]
              : []),
          ],
    cmd_qoder_overview: () => null,
    cmd_qoder_logout: () => null,
    cmd_trae_overview: () => ({
      name: "林同学",
      uidHint: "7be20d41",
      variant: "cn",
      expiresAt: Math.floor(now / 1000) + 5 * 86_400,
      canRefresh: false,
      desktop: true,
    }),
    cmd_trae_logout: () => null,
    cmd_chatgpt_overview: () => ({
      account:
        localStorage.getItem("__shot-chatgpt-out") === "1"
          ? null
          : { email: "lin@example.com", planType: "plus", planGranted: true, expired: false },
      background: false,
    }),
    cmd_chatgpt_login_start: () => ({ id: "shot", url: "https://auth.openai.com/api/accounts/authorize?state=shot" }),
    cmd_chatgpt_login_poll: () => null,
    cmd_chatgpt_login_cancel: () => null,
    cmd_chatgpt_set_background: () => null,
    cmd_chatgpt_logout: () => ({ revoked: true }),
    cmd_huggingface_account: () =>
      localStorage.getItem("__shot-hf") === "1"
        ? { username: "lin-student", name: "林同学", isPro: true, canPay: true, inferenceGranted: true, expired: false }
        : null,
    cmd_huggingface_login_start: () => ({ id: "shot", url: "https://huggingface.co/oauth/authorize?state=shot" }),
    cmd_huggingface_login_poll: () => null,
    cmd_huggingface_login_cancel: () => null,
    cmd_huggingface_logout: () => null,
    cmd_openrouter_login_start: () => ({ id: "shot", url: "https://openrouter.ai/auth?code_challenge=shot" }),
    cmd_openrouter_login_poll: () => null,
    cmd_openrouter_login_cancel: () => null,
    cmd_workbuddy_overview: () => ({
      account: { nickname: "林同学", uidHint: "a3f19c2e", refreshExpiresAt: Math.floor(now / 1000) + 26 * 86_400 },
      credits: { remain: 1834.5, total: 2500, used: 665.5, expiresAt: "2027-01-31T23:59:59+08:00" },
      creditsError: null,
      checkin: { active: true, checkedInToday: false, streakDays: 4, dailyCredit: 50, endsAt: null },
      checkinError: null,
    }),
    cmd_workbuddy_login_start: () => ({ state: "shot", authUrl: "https://www.codebuddy.cn/login?state=shot" }),
    cmd_workbuddy_login_poll: () => null,
    cmd_workbuddy_checkin: () => ({ claimed: true, credit: 50, status: { active: true, checkedInToday: true, streakDays: 5, dailyCredit: 50, endsAt: null } }),
    cmd_workbuddy_logout: () => null,
    cmd_asr_ready: () => localStorage.getItem("__shot-setup") !== "1",
    cmd_detect_ollama: () => null,
    // 跟着敲：__shot-code-python 有就是 Python 环境装好了，里面写的名字是下好了的包（「1」是一个包都没下）。
    cmd_code_runtime_status: () => {
      const packages = Object.entries(codePackages).map(([name, version]) => ({ name, version, installed: codeReady().includes(name) }));
      return {
        supported: true,
        pythonInstalled: codeReady().length > 0,
        pythonVersion: "3.14",
        pythonDownloadSize: 6_487_361,
        pythonSizeOnDisk: codeReady().length > 0 ? 13_400_000 : 0,
        pythonDownloading: false,
        packages,
        packagesDownloadSize: 5_800_000 * packages.filter((one) => !one.installed).length,
        packagesSizeOnDisk: 5_800_000 * packages.filter((one) => one.installed).length,
      };
    },
    cmd_code_missing: ({ codes }) => codeMissing(codes.join("\n")),
    cmd_code_python_download: ({ packages }) =>
      new Promise((resolve) => {
        setTimeout(() => window.__emit("code-python:download", { id: "python", received: 2_400_000, total: 6_487_361, done: false, error: null }), 50);
        setTimeout(() => {
          localStorage.setItem("__shot-code-python", ["1", ...codeReady(), ...packages].join(" "));
          resolve(null);
        }, 1500);
      }),
    // __shot-lecture-code：这一讲的课件里有代码（code-typing）；点了「抄出代码」才有几段。
    cmd_lecture_code: () => {
      if (localStorage.getItem("__shot-lecture-code") !== "1") return { snippets: [], spots: 0, scanned: false };
      const scanned = window.__codeScanned === true;
      return { snippets: scanned ? lectureCode : [], spots: 4, scanned };
    },
    cmd_scan_lecture_code: ({ videoId }) =>
      new Promise((resolve) => {
        for (const done of [0, 1, 2]) setTimeout(() => window.__emit(`code-scan:${videoId}`, { done, total: 4 }), 50 + done * 60);
        setTimeout(() => {
          window.__codeScanned = true;
          resolve({ failed: 1, error: "这页课件的截图读不出来" });
        }, 1500);
      }),
    cmd_cancel_code_scan: () => null,
    cmd_code_python_delete: ({ packagesOnly }) => {
      if (packagesOnly) localStorage.setItem("__shot-code-python", "1");
      else localStorage.removeItem("__shot-code-python");
      return null;
    },
    cmd_code_stop: () => null,
    cmd_code_run: ({ input }) => {
      const missing = input.lang === "python" ? codeMissing(input.code) : null;
      if (missing) return missing;
      const send = (event, at = 50) => setTimeout(() => window.__emit(`code-run:${input.runId}`, event), at);
      const done = (result, at) =>
        send({ kind: "done", result: { status: "ok", error: null, line: null, missing: null, prepared: [], ms: 12, ...result } }, at);
      const print = (text, err = false) => send({ kind: "output", chunks: [{ err, text }] });
      if (input.check) {
        // 交卷：Python 那道写对了 reverse 才全过；SQL 那道漏了空值的一行。
        const check = (one) => send({ kind: "check", check: { ok: true, got: null, error: null, line: null, want: null, ...one } });
        if (input.lang === "sql") {
          send({ kind: "table", table: { columns: ["name", "score"], rows: [["张三", "92.5"], ["李四", "78.0"], ["王小明", null]], more: false } });
          check({ ok: false, want: { columns: ["name", "score"], rows: [["张三", "92.5"], ["李四", "78.0"]], more: false } });
        } else {
          const right = input.code.includes("reverse");
          check(right ? { got: "[9, 4, 2]" } : { ok: false, got: "[2, 4, 9]" });
          check({ got: "[]" });
          check({ got: "[5, 5]" });
          check(right ? { got: "[3, 1]" } : { ok: false, error: "TypeError: '<' not supported between instances of 'str' and 'int'" });
        }
        done({}, 80);
      } else if (input.lang === "sql") {
        const table = (columns, rows, more = false) => send({ kind: "table", table: { columns, rows, more } });
        if (input.code.includes("FORM")) {
          done({ status: "error", line: 2, ms: 1, error: 'near "FORM": syntax error' }, 80);
        } else if (input.code.includes("student")) {
          table(["id", "name", "born", "score"], [["1", "张三", "2004-03-05", "92.5"], ["2", "李四", null, "78.0"], ["3", "王小明", "2005-11-20", null]]);
          table(["平均分"], [["85.25"]]);
          done({ ms: 2 }, 80);
        } else {
          table(["epoch", "loss"], [["7", "0.0931"], ["8", "0.0702"], ["9", "0.0588"], ["10", "0.0514"]]);
          done({ ms: 1, prepared: input.before.length > 0 ? ["training_log"] : [] }, 80);
        }
      } else if (input.code.includes("plt")) {
        print("[0.1  0.01]\n");
        send({ kind: "image", image: plotImage() });
        const rows = [["0", "0.1", "0.0514", "收敛"], ["1", "0.01", "0.4120", "太慢"], ["2", "1.5", "NaN", "发散"]];
        send({ kind: "table", table: { columns: ["", "学习率", "损失", "结果"], rows, more: false } });
        done({ ms: 640 }, 80);
      } else if (input.code.includes("while")) {
        print("n = 1\nn = 2\nn = 4\nn = 8\n");
        done({ status: "timeout", ms: 10_000 }, 1200);
      } else if (input.code.includes("input(")) {
        const [name = "", age = "0"] = input.stdin.split("\n");
        print(`你的名字：${name}\n几岁：${age}\n${name}，明年 ${Number(age) + 1} 岁\n`);
        done({ ms: 18 }, 80);
      } else if (input.code.includes("0.0")) {
        print("开始\n");
        done({ status: "error", line: 2, ms: 9, error: 'Traceback (most recent call last):\n  File "main.py", line 5, in <module>\n    mean([])\n    ~~~~^^^^\n  File "main.py", line 2, in mean\n    return sum(xs) / len(xs) + 0.0\n           ~~~~~~~~^~~~~~~~~\nZeroDivisionError: division by zero' }, 80);
      } else {
        print("1 7.2\n2 -2.88\n3 11.232\n4 -8.525\n5 19.135\n");
        done({}, 80);
      }
      return null;
    },
    // 本机小模型：16 GB 内存的电脑，推荐标准档；标准档下好了、测过速，轻档还没下载。
    cmd_local_llm_status: () => ({
      supported: true,
      totalMemory: 16 * 1024 ** 3,
      recommendedTier: "standard",
      slowTokensPerSecond: 8,
      models: [
        {
          id: "local:qwen3.5-2b",
          tier: "light",
          name: "Qwen3.5 2B",
          fileName: "Qwen3.5-2B-Q4_K_M.gguf",
          size: 1_280_835_840,
          installed: false,
          sizeOnDisk: 0,
          recommendedRamGb: 8,
          tasks: ["summary", "mindmap"],
          speed: null,
        },
        {
          id: "local:qwen3.5-4b",
          tier: "standard",
          name: "Qwen3.5 4B",
          fileName: "Qwen3.5-4B-Q4_K_M.gguf",
          size: 2_740_937_888,
          installed: localStorage.getItem("__shot-local") === "1",
          sizeOnDisk: 2_740_937_888,
          recommendedRamGb: 16,
          tasks: ["chapters", "summary", "mindmap"],
          speed: { modelId: "local:qwen3.5-4b", tokensPerSecond: 21.4, promptTokensPerSecond: 512, loadMs: 2300, device: "GPU：Apple M2", measuredAt: now - DAY },
        },
      ],
    }),
    // __shot-rewrite：默认模型换成了 DeepSeek，还有 12 讲是本机小模型写的；=done 写好了。
    cmd_local_rewrite_offer: () =>
      localStorage.getItem("__shot-rewrite") === "1"
        ? {
            profileName: "DeepSeek",
            videos: 12,
            courses: [
              { id: "c1", name: "机器学习导论", videos: 8 },
              { id: "c2", name: "线性代数", videos: 4 },
            ],
          }
        : null,
    cmd_rewrite_local_artifacts: async () => {
      setTimeout(() => window.__emit("local-rewrite:progress", { done: 5, total: 12, videoId: null }), 50);
      await new Promise((resolve) => setTimeout(resolve, 4000));
      localStorage.setItem("__shot-rewrite", "done");
      return { rewritten: 12, failed: 0, error: null };
    },
    cmd_cancel_local_rewrite: () => null,
    cmd_dismiss_local_rewrite: () => null,
    cmd_local_llm_download: () => null,
    cmd_local_llm_delete: () => null,
    cmd_local_llm_speed_test: () => ({ modelId: "local:qwen3.5-4b", tokensPerSecond: 21.4, promptTokensPerSecond: 512, loadMs: 0, device: "GPU：Apple M2", measuredAt: now }),
    cmd_setup_lecture_estimate: ({ models }) => ({
      tokens: { promptTokens: 90_000, cachedTokens: 0, completionTokens: 28_000, fromHistory: false, videos: 0 },
      costPerHourUsd: models.map((m) => (m.model.startsWith("deepseek") ? 0.0606 : 0.11)),
    }),
    cmd_sync_status: () => ({ enabled: false, state: "idle" }),
    cmd_list_trash: () => [
      { ...videos[3], id: "t1", title: "旧版 04 逻辑回归.mp4", deleted_at: now - 2 * DAY, expires_at: now + 28 * DAY, course_name: "机器学习导论" },
      { ...videos[5], id: "t2", title: "录屏测试.mp4", deleted_at: now - 12 * DAY, expires_at: now + 18 * DAY, course_name: "机器学习导论" },
    ],
    cmd_get_dev_logs: () => [
      { id: 1, at_ms: now - 60_000, kind: "llm", video_id: "v3", request: "summary", response: "ok", status: "ok" },
      { id: 2, at_ms: now - 30_000, kind: "asr", video_id: "v7", request: "transcribe", response: "timeout", status: "error" },
    ],
    cmd_get_course_knowledge: ({ courseId }) => (courseId === "c1" ? knowledge : null),
    cmd_rank_prerequisites: () => knowledge.route.edges.length,
    cmd_get_review_book: ({ courseId }) =>
      courseId === "c1"
        ? reviewBook
        : { title: null, generated_at: null, chapters: [], outline_stale: false, videos_with_notes: 2, videos_without_notes: [] },
    cmd_review_book_running: () => false,
    // 复习播客：第一章的两人对谈稿。
    cmd_review_podcast: ({ chapterIdx }) => ({
      chapter_idx: chapterIdx,
      generated_at: now - 3_600_000,
      lines: [
        { speaker: "host", text: "这一集复习梯度下降：损失怎么一步步变小。", say: "这一集复习梯度下降，损失怎么一步步变小" },
        { speaker: "guest", text: "先说最基本的：参数到底往哪个方向更新？", say: "先说最基本的，参数到底往哪个方向更新" },
        { speaker: "host", text: "沿负梯度。梯度指向函数值增长最快的方向，反过来走就是下山最快：$\\theta \\leftarrow \\theta - \\eta \\nabla L$。[N003 03:12]", say: "沿负梯度。梯度指向函数值增长最快的方向，反过来走就是下山最快：theta 减去学习率乘梯度" },
        { speaker: "guest", text: "那反向传播是另一种优化方法吗？", say: "那反向传播是另一种优化方法吗" },
        { speaker: "host", text: "不是。它只是把这个梯度高效地算出来，怎么走还是梯度下降说了算。[N019 02:10]", say: "不是。它只是把这个梯度高效地算出来，怎么走还是梯度下降说了算" },
        { speaker: "guest", text: "我总觉得学习率越大收敛越快。", say: "我总觉得学习率越大收敛越快" },
        { speaker: "host", text: "太大会在谷底两侧来回震荡，甚至发散；太小又几乎不动。所以常先大后小、逐步衰减。[N004 07:40]", say: "太大会在谷底两侧来回震荡，甚至发散；太小又几乎不动。所以常先大后小、逐步衰减" },
        { speaker: "guest", text: "批量、随机、小批量怎么选？", say: "批量、随机、小批量怎么选" },
        { speaker: "host", text: "全量平滑但慢，随机快但抖，小批量折中，还能借一点噪声跳出浅坑。[N005 11:05]", say: "全量平滑但慢，随机快但抖，小批量折中，还能借一点噪声跳出浅坑" },
        { speaker: "host", text: "小结：方向看负梯度，步子看学习率，每步用多少样本是速度和稳定的取舍。", say: "小结：方向看负梯度，步子看学习率，每步用多少样本是速度和稳定的取舍" },
      ],
    }),
    cmd_list_course_concepts: ({ courseId }) =>
      courseId === "c1" ? knowledge.groups.flatMap((g) => g.concepts) : courseId === "c2" && twoCourses() ? algebra : [],
    cmd_concept_due_counts: () => [{ concept_id: "k1", due: 2 }, { concept_id: "k3", due: 1 }],
    cmd_due_cards: () =>
      localStorage.getItem("__shot-code-quiz") === "1"
        ? [
            {
              ...dueCards[0],
              front: `${codeQuiz[0].stem}\n\`\`\`python\n${codeQuiz[0].code.starter}\n\`\`\``,
              back: `\`\`\`python\n${codeQuiz[0].answer}\n\`\`\`\n${codeQuiz[0].explanation}`,
              question_type: "code",
            },
          ]
        : dueCards,
    cmd_daily_totals: () => daily,
    cmd_course_totals: () => [
      { course_id: "c1", watched_ms: 5.3 * 3_600_000, last_ts: now - 3_600_000 },
      { course_id: "c2", watched_ms: 1.4 * 3_600_000, last_ts: now - 2 * DAY },
      { course_id: "c3", watched_ms: 0.5 * 3_600_000, last_ts: now - 9 * DAY },
    ],
    cmd_continue_learning: () => [
      { course_id: "c1", course_name: "机器学习导论", video_id: "v3", video_title: "03 梯度下降的直觉.mp4", last_ts: now - 3_600_000 },
    ],
    cmd_course_video_ids: () => videos.map((v) => [v.course_id, v.id]),
    // 界面层长期数据：默认是空的；场景要「上次问过」的对话时把条目写进 __shot-client-store 再刷新。
    cmd_client_store_load: () => JSON.parse(localStorage.getItem("__shot-client-store") ?? "[]"),
    cmd_client_store_put: () => null,
    cmd_video_progress: () =>
      videos.filter((v) => progress[v.id]).map((v) => ({ video_id: v.id, position_ms: Math.round(v.duration_ms * progress[v.id]), duration_ms: v.duration_ms, course_id: v.course_id, updated_at: now - 86_400_000 - (v.id === "v3" ? 0 : 3_600_000) })),
    cmd_count_due: () => 12,
    cmd_card_box: () => [12, 5, 23, 41, 9],
    // 日历导出：接下来两周每天到期几张（每三天空一天），按课程分。
    cmd_review_forecast: (args) =>
      (args?.boundaries ?? []).slice(1).map((_, i) =>
        i % 3 === 2
          ? { total: 0, courses: [] }
          : { total: 12 - (i % 5) * 2, courses: [{ name: "机器学习导论", count: 8 - (i % 5) * 2 }, { name: "线性代数的本质", count: 4 }] },
      ),
    cmd_save_calendar_file: () => "/Users/me/Desktop/CoursePilot 学习日程.ics",
    cmd_srs_params_info: () => ({
      trained: true,
      trainedAt: now - 3 * 86_400_000,
      reviewCount: 1486,
      cardCount: 312,
      rmse: 0.027,
      previousRmse: 0.041,
      availableItems: 1174,
      minItems: 64,
    }),
    cmd_next_due_at: () => now + 3 * 3_600_000,
    cmd_due_by_course: () => [["c1", 9], ["c2", 3]],
    cmd_weak_concepts: () => [
      { concept_id: "k1", name: "学习率衰减", course_id: "c1", course_name: "机器学习导论", reviews: 8, fails: 4, again_rate: 0.5 },
      { concept_id: "k2", name: "偏差-方差权衡", course_id: "c1", course_name: "机器学习导论", reviews: 6, fails: 2, again_rate: 0.33 },
      { concept_id: "k3", name: "特征向量", course_id: "c2", course_name: "线性代数的本质", reviews: 5, fails: 2, again_rate: 0.4 },
    ],
  };

  const unknown = new Set();
  let callbackId = 0;
  // 事件：listen 时记下回调，window.__emit 按事件名回放（助手流式回答等靠它）。
  const callbacks = new Map();
  const listeners = new Map();
  window.__emit = (event, payload) => {
    for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload });
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: (callback) => {
      const id = ++callbackId;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: () => {},
    convertFileSrc: (path) => path,
    invoke: async (cmd, args) => {
      if (cmd === "plugin:mobile-files|system_bar_insets") return safeArea ?? { top: 0, right: 0, bottom: 0, left: 0 };
      if (cmd === "plugin:event|listen") {
        const list = listeners.get(args.event) ?? [];
        list.push(args.handler);
        listeners.set(args.event, list);
        return args.handler;
      }
      if (cmd === "plugin:dialog|open") return localStorage.getItem("__shot-folder");
      if (cmd === "plugin:dialog|save") return localStorage.getItem("__shot-save");
      // 手机上选文件会拷进 App 自己的目录：拍图时原样交回选的那个路径。
      if (cmd === "plugin:mobile-files|pick_and_persist_file") {
        const path = localStorage.getItem("__shot-folder");
        return path ? { path, durationMs: null } : null;
      }
      if (cmd === "plugin:mobile-files|cache_report")
        return { "shared-files": 18_874_368, feynman: 7_340_032, eligible: 12_582_912, free: 13_314_398_617, freed: 0 };
      if (cmd === "plugin:mobile-files|persist_picked_file") return args?.sourceUri ?? null;
      // 数据线导入：两个拷完的视频、一个还在拷；Android 带「导入」文件夹的路径。
      if (cmd === "plugin:mobile-files|list_cable_files") {
        const android = /Android/i.test(navigator.userAgent);
        const base = android ? "/storage/emulated/0/Android/media/dev.courseai.app/导入" : "/var/mobile/Documents";
        const MB = 1024 * 1024;
        return {
          files: [
            { name: "10 强化学习入门.mp4", path: `${base}/10 强化学习入门.mp4`, size: 412 * MB },
            { name: "11 生成模型.mp4", path: `${base}/11 生成模型.mp4`, size: 1.6 * 1024 * MB },
            { name: "12 期末复习.mp4", path: `${base}/12 期末复习.mp4`, size: 96 * MB, settling: true },
          ],
          scanned: 4,
          folder: android ? "Android/media/dev.courseai.app/导入" : null,
        };
      }
      // 从 B 站分享进来（Android）：__shot-share 里放分享的文字，取一次就没了。
      if (cmd === "plugin:mobile-files|take_launch") {
        const text = localStorage.getItem("__shot-share");
        localStorage.removeItem("__shot-share");
        return { target: "", text: text ?? undefined };
      }
      if (cmd === "plugin:app|version") return "0.4.1";
      if (cmd.startsWith("plugin:")) return null;
      // __shot-hang：这几条命令（逗号分隔）一直不返回，用来拍「还在读」的样子。
      if (localStorage.getItem("__shot-hang")?.split(",").includes(cmd)) return new Promise(() => {});
      // __shot-reject：这几条命令一读就报错，用来拍「没读成」的样子。
      if (localStorage.getItem("__shot-reject")?.split(",").includes(cmd)) throw "database is locked";
      const handler = handlers[cmd];
      if (handler) return handler(args ?? {});
      unknown.add(cmd);
      window.__unknownCmds = [...unknown];
      // 列表类命令给空数组，其余给 null：前端多数据点都能优雅退化。
      return /list|due|logs|usage|concepts|weak|by_course|video_ids|daily|progress|totals/.test(cmd) ? [] : null;
    },
  };
}

/**
 * 把后端回来的名字、标题都接上一截很长的尾巴（中英混排、带一个不断开的长词），
 * 用来找出哪里没有省略号、被撑出屏幕。接在 installMockIpc 后面注入，同样必须自包含。
 */
export function installLongNames() {
  const tail = "：从直觉到推导的完整一讲，附三个例题和 Gradient-Descent-Convergence-Analysis-Part-1";
  const keys = new Set([
    "name", "title", "video_title", "videoTitle", "course_name", "courseName", "chapter_title", "lecture_title",
  ]);
  // 后缀留在最后：界面按它认文件类型，显示时会去掉。
  const lengthen = (text) =>
    text && !text.includes(tail) ? text.replace(/(\.[a-z0-9]{2,4})?$/i, (extension) => tail + extension) : text;
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        typeof item === "string" && keys.has(key) ? lengthen(item) : walk(item),
      ]),
    );
  };
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  internals.invoke = async (cmd, args) => {
    const result = await invoke(cmd, args);
    return cmd.startsWith("cmd_") ? walk(result) : result;
  };
}
