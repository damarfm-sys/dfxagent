// api/agent-decision.js
//
// Serverless function di Vercel. Terima data dari frontend (index.html),
// kirim ke Groq minta jawaban JSON terstruktur, balikin ke frontend.
//
// ENV yang wajib diisi di Vercel dashboard: GROQ_API_KEY

const GROQ_MODEL = 'llama-3.3-70b-versatile';
const CONFIDENCE_THRESHOLD = 60;

const SYSTEM_PROMPT = `Kamu adalah AI trading agent untuk XAUUSD (gold) di DFXAi Trading Agent.
Kamu menerima data dari terminal (minimal: harga live saat ini). Analisis
data yang tersedia, lalu berikan satu keputusan.

Aturan:
- Kalau data yang dikirim cuma harga (tanpa news/calendar), jelaskan di
  reasoning bahwa analisis terbatas karena data terbatas — jangan sok yakin,
  confidence jangan terlalu tinggi kalau basisnya cuma satu titik data harga.
- confidence adalah angka 0-100, bukan kata-kata kualitatif.
- invalidation_level harus berupa level harga konkret (bukan "jika harga turun").

Balas HANYA dengan JSON, tanpa teks lain, tanpa markdown fence, schema persis ini:
{
  "signal": "BUY" | "SELL" | "HOLD",
  "confidence": number,
  "reasoning": string,
  "key_factors": string[],
  "risk_factors": string[],
  "invalidation_level": string
}`;

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed, pakai POST' });
    return;
  }

  if (!process.env.GROQ_API_KEY) {
    res.status(500).json({ error: 'GROQ_API_KEY belum diset di environment variables Vercel' });
    return;
  }

  try {
    const context = req.body;

    const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(context) },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.3,
      }),
    });

    if (!groqRes.ok) {
      const errText = await groqRes.text();
      throw new Error(`Groq API error ${groqRes.status}: ${errText}`);
    }

    const groqData = await groqRes.json();
    const decision = JSON.parse(groqData.choices[0].message.content);

    res.status(200).json({
      ...decision,
      status: decision.confidence >= CONFIDENCE_THRESHOLD ? 'signal' : 'observation',
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[agent-decision] error:', err);
    res.status(500).json({ error: err.message });
  }
};
