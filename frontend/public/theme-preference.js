const citeladderCookie = (name) =>
  document.cookie
    .split('; ')
    .find((part) => part.startsWith(name + '='))
    ?.slice(name.length + 1);
try {
  const stored = citeladderCookie('citeladder_theme');
  const device = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const theme = stored === 'light' || stored === 'dark' ? stored : device;
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
} catch {}
try {
  const colorTheme = citeladderCookie('citeladder_color_theme');
  if (colorTheme && /^[a-z-]+$/.test(colorTheme))
    document.documentElement.dataset.colorTheme = colorTheme;
} catch {}
try {
  if (localStorage.getItem('citeladder:app:sidebar-collapsed') === '1') {
    document.documentElement.dataset.sidebarRail = '';
  }
} catch {}
try {
  const dismissed = localStorage.getItem('citeladder:announcement-dismissed');
  if (dismissed && /^[a-z-]+$/.test(dismissed))
    document.documentElement.dataset.announcementDismissed = dismissed;
} catch {}
