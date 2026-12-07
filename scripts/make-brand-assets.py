from PIL import Image
from pathlib import Path

base = Path(r"C:\Users\Public\nodejs\School_app\public\assets\images")
src = Image.open(base / "school-crest.jpg").convert("RGB")

sizes = {
    "logo.png": 512,
    "logo-crest.png": 512,
    "logo-dark.png": 256,
    "logo-light.png": 256,
    "logo_sm.png": 128,
    "logo_sm_dark.png": 128,
    "favicon.png": 64,
    "apple-touch-icon.png": 180,
}

for name, size in sizes.items():
    img = src.resize((size, size), Image.LANCZOS)
    img.save(base / name, optimize=True)
    print("wrote", name, size)

# Real multi-resolution .ico files (the old favicon.ico was a JPEG).
src.resize((256, 256), Image.LANCZOS).save(
    base / "favicon.ico",
    sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
)
print("wrote favicon.ico")

src.resize((64, 64), Image.LANCZOS).save(
    base / "favicon2.ico",
    sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
)
print("wrote favicon2.ico")
