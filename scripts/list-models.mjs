// npm run models
// Checks your Gemini key and lists the models it can use, so you can pick a MODEL name.
import fs from 'node:fs';
import OpenAI from 'openai';

// Read .env.local the simple way (KEY=value lines), so this works without extra tools.
const env = {};
if (fs.existsSync('.env.local'))
  for (const line of fs.readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
const key = process.env.GEMINI_API_KEY || env.GEMINI_API_KEY;
if (!key) {
  console.error('No GEMINI_API_KEY found. Put it in .env.local (see .env.example).');
  process.exit(1);
}
const client = new OpenAI({ apiKey: key, baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/' });
try {
  const names = [];
  for await (const m of client.models.list()) names.push(m.id.replace(/^models\//, ''));
  const chat = names.filter((n) => n.startsWith('gemini') && !/embedding|image|tts|audio|live/.test(n)).sort();
  console.log('Your key works. Gemini chat models it can use:\n');
  for (const n of chat) console.log('  ' + n);
  console.log('\nThe app uses gemini-3.8-flash unless you set MODEL in .env.local. Pick a "flash" model for the free tier.');
} catch (err) {
  console.error('Could not list models:', err?.status ?? '', err?.message ?? err);
  console.error('Check that the key is right and that you created it at https://aistudio.google.com/apikey');
  process.exit(1);
}
