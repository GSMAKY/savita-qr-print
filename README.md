# सविता जन सेवा केन्द्र — QR Print Queue
Customer QR scan karke PDF/photo bhejta hai, dukaan admin queue se print/download karti hai.
Surjeet Kumar Verma, +91 7522010241.

## Deploy (free)
1. GitHub repo banao, ye files upload karo.
2. Vercel me repo import karo (Hobby free).
3. Neon free project (client-sites) se DATABASE_URL lo; Vercel env me DATABASE_URL, AUTH_SECRET (lamba random), SETUP_CODE (dukaan ko dene wala code) set karo.
4. Deploy ke baad https://<site>/#admin kholo, SETUP_CODE + apna password set karo. Password baad me queue page se badal sakte ho.
5. QR poster: https://<site>/poster.html print karke dukaan par lagao.

Tables pehle API call par apne aap ban jati hain. Document print-done par ya 24 ghante baad delete ho jata hai.
Asal auto-print ke liye printer wala computer chahiye; ye setup ek-click print/download queue deta hai. File limit 4 MB.
