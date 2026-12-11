# PyCode — סביבת Python בסגנון VS Code שרצה על האייפד

עורך קוד והרצת Python **מקומית על האייפד** — בלי שרת, בלי חיבור מרוחק, בלי דיליי. אחרי הפתיחה הראשונה עובד גם בלי אינטרנט.

## התקנה על האייפד
1. פתח ב-Safari את כתובת האתר (GitHub Pages של הריפו).
2. כפתור השיתוף ⬆️ ← **הוסף למסך הבית**.
3. פתח מהאייקון — האפליקציה תרוץ במסך מלא כמו אפליקציה רגילה.

## מה יש בפנים
| | |
|---|---|
| **עורך** | Monaco — אותו מנוע עריכה של VS Code: ריבוי סמנים, חיפוש/החלפה, קיפול, minimap, sticky scroll, צביעת סוגריים |
| **IntelliSense** | השלמה אוטומטית, תיעוד בריחוף, חתימות פונקציה, ⌘+קליק להגדרה, מציאת הפניות, שינוי שם (F2), Outline — מבוסס Jedi |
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
