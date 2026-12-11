// Starter project created on first launch.
export const SAMPLE_PROJECT = {
  "main.py": `"""Welcome to PyCode — a VS Code-style Python editor that runs on your iPad.

Press ▶ (or F5 / ⌘↵) to run this file. Everything runs locally, even offline.
"""
from utils import greet, fibonacci


def main() -> None:
    name = input("What's your name? ")
    print(greet(name))

    n = int(input("How many Fibonacci numbers? "))
    print(f"The first {n} Fibonacci numbers:", fibonacci(n))


if __name__ == "__main__":
    main()
`,
  "utils.py": `"""Helper functions — hover over them in main.py, or ⌘-click to jump here."""


def greet(name: str) -> str:
    """Return a friendly greeting for *name*."""
    name = name.strip() or "stranger"
    return f"Hello, {name}! 👋"


def fibonacci(n: int) -> list[int]:
    """Return the first *n* Fibonacci numbers."""
    numbers = []
    a, b = 0, 1
    for _ in range(n):
        numbers.append(a)
        a, b = b, a + b
    return numbers
`,
  "examples/plot_demo.py": `"""numpy + matplotlib: figures appear in the PLOTS panel.
(The packages are downloaded automatically the first time, then work offline.)"""
import numpy as np
import matplotlib.pyplot as plt

x = np.linspace(0, 2 * np.pi, 200)
plt.plot(x, np.sin(x), label="sin(x)")
plt.plot(x, np.cos(x), label="cos(x)")
plt.title("Trigonometry")
plt.legend()
plt.grid(alpha=0.3)
plt.show()
`,
  "examples/files_demo.py": `"""Programs can read and write project files — they appear in the Explorer."""
import csv
import time

with open("scores.csv", "w", newline="") as f:
    writer = csv.writer(f)
    writer.writerow(["name", "score"])
    for name, score in [("Dana", 91), ("Omer", 84), ("Noa", 97)]:
        writer.writerow([name, score])
        print("saved", name)
        time.sleep(0.3)

with open("scores.csv") as f:
    rows = list(csv.DictReader(f))
best = max(rows, key=lambda r: int(r["score"]))
print(f"Best score: {best['name']} ({best['score']})")
`,
};
