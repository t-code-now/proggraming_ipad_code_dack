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
- **מגבלה אמיתית:** ספריות עם קוד C/C++/Rust שאין להן גרסת WebAssembly (למשל PyTorch, TensorFlow) לא יכולות לרוץ בדפדפן. כך גם קוד שמשתמש ב-`subprocess`, threads אמיתיים או sockets ישירים. במקרה כזה המערכת תכתוב בדיוק מה הסיבה.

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
