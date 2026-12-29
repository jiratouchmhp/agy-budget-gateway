// Stands in for agy: one model call per line of the prompt, then does what the answer says.
import fs from 'node:fs';
import path from 'node:path';

const prompt = process.argv[process.argv.indexOf('-p') + 1];
const url = `${process.env.AGY_LLM_GATEWAY_URL}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`;
let text = '';
for (let turn = 0; turn < 20; turn += 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.AGY_LLM_GATEWAY_API_KEY}` },
    body: JSON.stringify({ labels: { prompt, turn }, generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' } } }),
  });
  if (!res.ok) {
    console.error(`HTTP ${res.status}`);
    process.exit(1);
  }
  const frames = (await res.text()).split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const parts = frames.flatMap((f) => f.candidates?.[0]?.content?.parts ?? []);
  const calls = parts.filter((p) => p.functionCall);
  for (const { functionCall } of calls) {
    const target = functionCall.args.path;
    if (functionCall.name === 'delete') {
      fs.rmSync(target, { recursive: true, force: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const data = functionCall.args.base64 ? Buffer.from(functionCall.args.base64, 'base64') : functionCall.args.content;
      fs.writeFileSync(target, data);
    }
  }
  if (!calls.length) {
    text = parts.map((p) => p.text).join('');
    break;
  }
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }));
