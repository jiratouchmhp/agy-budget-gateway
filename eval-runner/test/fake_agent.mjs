// Stands in for agy: one model call per line of the prompt, then does what the answer says.
import fs from 'node:fs';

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
  for (const { functionCall } of calls) fs.writeFileSync(functionCall.args.path, functionCall.args.content);
  if (!calls.length) {
    text = parts.map((p) => p.text).join('');
    break;
  }
}
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: text } }));
