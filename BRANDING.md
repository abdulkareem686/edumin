# Brand assets

The school crest now drives every logo surface in the application.

## Source and generated files

Source: `public/assets/images/school-crest.jpg` (the supplied 1024×1024 crest).

| File | Size | Used for |
| --- | --- | --- |
| `logo.png` | 512×512 | sidebar mark, login lock-up, report cards, receipts |
| `logo-crest.png` | 512×512 | spare/canonical copy |
| `logo-dark.png`, `logo-light.png` | 256×256 | templates that expect a dark/light logo |
| `logo_sm.png`, `logo_sm_dark.png` | 128×128 | compact/collapsed contexts |
| `favicon.png` | 64×64 | browser tab, login, CBT shell |
| `favicon.ico` | 16–256 multi-size | legacy `favicon.ico` links |
| `favicon2.ico` | 16–64 | secondary icon reference |
| `apple-touch-icon.png` | 180×180 | iOS home screen |

Regenerate them (Python + Pillow):

```bash
python scripts/make-brand-assets.py
```

## Where it appears

- **Sidebars** — admin, teacher, student and parent: `.aa-brand-mark` now renders
  the crest (38px; 30px when the sidebar is collapsed) with a rounded frame.
- **Login page** — the brand lock-up uses `logo.png` at 58px, without the old
  white padding tile.
- **Report cards** — term and session report headers show a 72px crest above the
  school name.
- **Fee receipt** — 58px crest above the school name in the printed header.
- **Browser tab** — every template now points at
  `/assets/images/favicon.png` (relative and `/images/...` variants were
  normalised), and the `.ico` files are real multi-resolution icons rather than
  a renamed JPEG.

## Styling

Brand-mark sizing and framing live in `public/assets/css/theme-2027.css`:

```css
.logo .aa-brand-mark { width:38px; height:38px; border-radius:10px; overflow:hidden; }
.logo .aa-brand-mark img { width:100%; height:100%; object-fit:cover; }
.logo-sm .aa-brand-mark { width:30px; height:30px; }
```

The login lock-up styles are scoped inside `page-login.ejs` (`.lg-brand__logo`).

## Screenshots

- `docs/login-desktop.png`
- `docs/login-mobile.png`
- `docs/dashboard-sidebar.png`
