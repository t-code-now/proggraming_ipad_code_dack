# PyCode — סביבת Python בסגנון VS Code שרצה על האייפד

עורך קוד והרצת Python **מקומית על האייפד** — בלי שרת, בלי חיבור מרוחק, בלי דיליי. אחרי הפתיחה הראשונה עובד גם בלי אינטרנט.

## התקנה על האייפד
1. פתח ב-Safari את כתובת האתר (GitHub Pages של הריפו).
2. כפתור השיתוף ⬆️ ← **הוסף למסך הבית**.
3. פתח מהאייקון — האפליקציה תרוץ במסך מלא כמו אפליקציה רגילה.

## PyCode Terminal: אפליקציית טרמינל לאייפד (nvim + NvChad)
PyCode עצמו רץ ב-Safari (או כקיצור במסך הבית). האפליקציה המותקנת היא **טרמינל אמיתי על המחשב שלך**: nvim עם NvChad, git, Python וכל השאר, במסך מלא באייפד עם המקלדת החיצונית. היא גם מתחברת ישירות דרך ה-Wi-Fi הביתי, כמעט בלי דיליי.

**במחשב:**
1. פעם אחת: `python pycode_server.py --setup-nvchad`. זה מתקין Neovim, NvChad, git, ripgrep, Node וקומפיילר (ב-Windows דרך winget).
2. בכל פעם: `python pycode_server.py --lan`. ‏`--lan` מאפשר חיבור ישיר באותה רשת. ב-Windows, אם נשאלים, מאשרים ל-Python גישה לרשתות פרטיות.
3. מעבירים לאייפד את הקישור שהשרת מדפיס, ובאפליקציה מדביקים אותו פעם אחת.

**מרחוק (רשת אחרת, סלולר, עבודה): Tailscale.** מתקינים [Tailscale](https://tailscale.com) (חינמי) במחשב ובאייפד ומתחברים עם אותו חשבון. מאותו רגע האייפד מתחבר למחשב ישירות ומוצפן מכל מקום, בלי לעבור דרך Cloudflare: הדיליי הוא רק המרחק האמיתי, והכתובת קבועה. אפשר אפילו להריץ `python pycode_server.py --lan --no-tunnel`, והקישור שיודפס ישתמש בכתובת ה-Tailscale. בשורה העליונה יופיע "Tailscale · direct".

באפליקציה: הכפתור **nvim** פותח את Neovim. בשורה התחתונה יש Esc, Ctrl, Tab וחצים, ו-A-/A+ משנים את גודל הטקסט. בשורה העליונה כתוב "home network · direct" כשהחיבור ישיר, ו-"via internet" כשהוא עובר דרך האינטרנט. אותו טרמינל זמין גם ב-PyCode ב-Safari (כפתור ⌨ בסרגל הצד), אבל שם החיבור תמיד עובר דרך האינטרנט.

**הורדה:** [PyCode.ipa](https://github.com/t-code-now/proggraming_ipad_code_dack/releases/download/ios-latest/PyCode.ipa) — GitHub בונה אותה מחדש אוטומטית בכל עדכון ([דף הגרסה](https://github.com/t-code-now/proggraming_ipad_code_dack/releases/tag/ios-latest)).

**התקנה מ-Windows (פעם ראשונה, Apple ID חינמי):**
1. התקן את [Sideloadly](https://sideloadly.io) ואת iTunes מהאתר של אפל (לא מה-Microsoft Store).
2. חבר את האייפד בכבל, פתח את Sideloadly, גרור אליו את `PyCode.ipa`, הזן Apple ID ולחץ **Start**.
3. באייפד: הגדרות ← כללי ← **ניהול VPN והתקנים** ← אשר את המפתח (ה-Apple ID שלך). ב-iPadOS 16+ גם: הגדרות ← פרטיות ואבטחה ← **Developer Mode** ← הפעל (האייפד יופעל מחדש).

**החידוש כל 7 ימים (מגבלה של Apple ID חינמי) — בלי לאבד כלום:**
- **SideStore** (מומלץ) — מחדש על האייפד עצמו, בלי מחשב; אפשר לתזמן באפליקציית "קיצורים" שירוץ אוטומטית כל יום.
- או **AltStore + AltServer** ב-Windows — מחדש לבד ברקע דרך Wi-Fi כשהמחשב דולק.
- או פשוט להתקין שוב עם Sideloadly. חידוש או עדכון שומרים את כל הקבצים; גם אם עברו 7 ימים והאפליקציה לא נפתחת — הקבצים לא נמחקים, וחידוש מחזיר הכל.
- חשבון מפתח בתשלום (99$ לשנה) מבטל את מגבלת ה-7 ימים.

## מה יש בפנים
| | |
|---|---|
| **עורך** | CodeMirror 6 בעיצוב VS Code (Dark/Light Modern) — מהיר באייפד, עם מקלדת חיצונית או על המסך: ריבוי סמנים (⌘D), חיפוש/החלפה, קיפול, קווי הזחה, סגירת סוגריים |
| **IntelliSense** | השלמה מיידית (שמות בקובץ, builtins) + השלמה חכמה של Jedi, תיעוד בריחוף, חתימות פונקציה, F12 / ⌘+קליק להגדרה (גם לספרייה הסטנדרטית), מציאת הפניות (⇧F12), שינוי שם (F2) |
| **בדיקת שגיאות** | pyflakes בזמן הקלדה + סימון השורה של שגיאת ריצה |
| **הרצה** | Python 3.14 (Pyodide/WebAssembly) ב-thread נפרד: `input()`, `time.sleep`, עצירה (Ctrl+C), asyncio, sqlite3, קבצים |
| **טרמינל** | xterm.js עם `python`, `pip`, `ls`, `cat`, היסטוריה, Tab completion, REPL אינטראקטיבי |
| **ספריות** | `pip install`, `pip install -r requirements.txt`, ו**התקנה אוטומטית** של כל import חסר |
| **גרפים** | matplotlib מוצג בלשונית PLOTS |
| **שיתוף** | קישור שפותח את הקוד אצל כל אחד, גיליון השיתוף של האייפד (AirDrop, וואטסאפ, מייל), העתקה, zip |
| **פרויקטים** | כמה Workspaces, ייבוא/ייצוא zip, העלאת קבצים |
| **אייפד** | שורת מקשים מעל המקלדת (Tab, Esc, סוגריים, חצים, ▶), לחיצה ארוכה = תפריט, התאמה לרוחב/גובה |

## ספריות (Packages)
- **כל ספרייה ב-Python טהור מ-PyPI** — מותקנת ועובדת (requests, flask-style libs, rich, tabulate, pydantic v1, sympy…).
- **~250 ספריות עם קוד מקומפל שנבנו ל-WebAssembly** — numpy, pandas, scipy, scikit-learn, matplotlib, pillow, opencv, shapely, lxml, cryptography ועוד.
- אחרי התקנה ראשונה החבילה נשמרת במטמון ועובדת גם offline, והיא מותקנת מחדש אוטומטית בכל פתיחה.
- **מגבלה של הרצה באייפד:** ספריות עם קוד C/C++/Rust שאין להן גרסת WebAssembly (למשל PyTorch, TensorFlow), וקוד עם `subprocess`, threads אמיתיים או sockets — לא רצים בדפדפן. לשם כך יש **הרצה על המחשב** (למטה), שם הכל עובד.

## הרצה על המחשב — לכל ספרייה (PyTorch, TensorFlow, GPU…)
העריכה נשארת על האייפד (בלי דיליי), ורק ההרצה עוברת למחשב עם ה-Python האמיתי שלו. עובד: כל ספרייה, threads, subprocess, sockets, GPU, קבצים גדולים.

**הגדרה חד-פעמית במחשב**
1. התקן Python 3.9+ ו-cloudflared (מנהרה מוצפנת חינמית — Safari מחייב חיבור מוצפן):
   ```bash
   brew install cloudflared                          # macOS
   ```
   ```bash
   winget install --id Cloudflare.cloudflared        # Windows
   ```
2. הורד את [`server/pycode_server.py`](server/pycode_server.py) והרץ:
   ```bash
   python pycode_server.py
   ```
3. השרת מדפיס **קישור** — פתח אותו באייפד (AirDrop / הודעה / מייל לעצמך). עם `pip install qrcode` יוצג גם QR לסריקה.

**באייפד:** הכפתור השמאלי בשורת המצב (💻 iPad / שם המחשב) מחליף בין "הרץ על האייפד" ל"הרץ על המחשב". הטרמינל, `pip install`, ‏`input()`, עצירה, גרפים, סימון שגיאות ו-REPL עובדים בשני המצבים.

- הפרויקטים נשמרים במחשב בתיקייה `~/PyCodeProjects/<שם ה-workspace>`; קבצים שהתוכנית יוצרת חוזרים לאייפד.
- ספריות מותקנות ל-Python שהריץ את השרת. לסביבה וירטואלית/conda: `python pycode_server.py --python /path/to/python`.
- אבטחה: חיבור מוצפן + טוקן סודי (נשמר ב-`~/.pycode/token`). ‏`--new-token` מנתק את כל המכשירים המחוברים.
- כתובת המנהרה משתנה בכל הפעלה של השרת — פשוט פותחים את הקישור החדש.

## איפה הקבצים נשמרים
- **מקומית באייפד**, בתוך האפליקציה (IndexedDB) — נשמר אוטומטית, עובד בלי אינטרנט. האפליקציה מבקשת מ-iPadOS אחסון קבוע.
- הקבצים **לא** מופיעים באפליקציית "קבצים". לגיבוי: תפריט ☰ ← **Back Up All to Files / iCloud** (zip של כל ה-workspaces), ושחזור עם **Restore from Backup**. אחת לשבוע מופיעה תזכורת אם יש שינויים שלא גובו.
- ⚠️ מחיקת האייקון ממסך הבית מוחקת את הקבצים — גבה קודם.

## קיצורי מקלדת (מקלדת חיצונית)
| פעולה | מקש |
|---|---|
| הרצת קובץ | F5 / ⌘↵ |
| הרצת שורה/בחירה ב-REPL | ⇧↵ |
| עצירה | ⇧F5 / Ctrl+C בטרמינל |
| פלטת פקודות | ⌘⇧P |
| מעבר לקובץ | ⌘P |
| טרמינל | Ctrl+` |
| חיפוש בכל הקבצים | ⌘⇧F |
| סרגל צד / פאנל | ⌘B / ⌘J |
| שיתוף | ⌥S |
| עיצוב קוד (Black) | ⇧⌥F |

## פיתוח
```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # dist/
```
דחיפה ל-`main` מפרסמת אוטומטית ל-GitHub Pages (`.github/workflows/deploy.yml`).
