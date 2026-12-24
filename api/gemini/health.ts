interface VercelLikeReq {
  method?: string;
}

interface VercelLikeRes {
  status: (code: number) => VercelLikeRes;
  json: (data: unknown) => void;
  setHeader: (name: string, value: string) => void;
}

export default function handler(req: VercelLikeReq, res: VercelLikeRes): void {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  const apiKey = process.env.GEMINI_API_KEY;
  const configured = Boolean(apiKey && apiKey.trim() && apiKey !== 'MY_GEMINI_API_KEY');
  res.status(200).json({ ok: true, configured, model: 'gemini-helium' });
}
