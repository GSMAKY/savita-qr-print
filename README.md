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

## Online Payment (UPI)
Dashboard > Online Payment Settings me dukaan apna UPI ID, UPI naam, B/W aur Colour per-page rate set kare.
Customer upload ke baad amount (pages x copies x rate, PDF pages browser me gine jate hain, estimate) UPI QR/deep-link se pay karke UTR bhejta hai.
Queue me status: PAYMENT BAAKI -> VERIFICATION BAAKI -> dukaan Verify dabaye tab PAID. Bina verification Paid nahi dikhta.
UPI ID khaali ho to payment step skip, purana flow chalta hai. 5 din summary me Paid amount bhi aata hai.

## Print Agent (Windows)
Dashboard > Print Agent se alag agent key banayein (admin password share nahi hota), script + ek-click setup download karein.
Guide: /agent-guide.html (Hindi). Agent queue poll karke Paid/na-payment pending document download karke default printer par print bhejta hai,
status update karta hai, local file delete karta hai, log rakhta hai. Key dashboard se revoke ho sakti hai.
PDF ke pakke silent print ke liye muft SumatraPDF.exe script wale folder me rakhein (guide me detail).
