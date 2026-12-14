// SSE 端到端验证：桥 -> 上游 -> course-ai 拿到的形状
const BASE = process.env.WB_BASE || 'http://127.0.0.1:8797';

async function main() {
  const body = {
    model: 'hy4std',
    messages: [{ role: 'user', content: 'Say hi in exactly three words.' }],
    max_tokens: 256,
    stream: true,
  };
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  console.log('status =', res.status, '| content-type =', res.headers.get('content-type'));

  const text = await res.text();
  const lines = text.split('\n');
  const dataLines = lines.filter((l) => l.startsWith('data: '));
  console.log('data lines =', dataLines.length);
  console.log('first 3 :', dataLines.slice(0, 3));
  console.log('last 2  :', dataLines.slice(-2));

  let assembled = '';
  let lastUsage = null;
  let done = false;
  for (const l of dataLines) {
    const p = l.slice(6).trim();
    if (p === '[DONE]') { done = true; continue; }
    try {
      const j = JSON.parse(p);
      const d = j.choices?.[0]?.delta?.content;
      if (d) assembled += d;
      if (j.usage) lastUsage = j.usage;
    } catch {
      console.log('!! unparsable chunk:', p.slice(0, 80));
    }
  }
  console.log('assembled =', JSON.stringify(assembled));
  console.log('[DONE]    =', done);
  console.log('usage     =', lastUsage && {
    pt: lastUsage.prompt_tokens,
    ct: lastUsage.completion_tokens,
    credit: lastUsage.x_workbuddy?.credit,
  });
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
