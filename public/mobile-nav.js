(function initMobileAppNav() {
  if (document.getElementById('pdMobileNav')) return;

  const path = window.location.pathname;
  const items = [
    { label: 'Home', href: '/', match: (p) => p === '/' || p === '/index.html', icon: '⌂' },
    { label: 'Alerts', href: '/updates.html', match: (p) => p.includes('updates'), icon: '🔔' },
    { label: 'CBT Mock', href: '/mock.html', match: (p) => p.includes('mock'), icon: '📝' },
    { label: 'Cutoff', href: '/cutoff.html', match: (p) => p.includes('cutoff'), icon: '📊' },
    { label: 'Bundle', href: '/bundle.html', match: (p) => p.includes('bundle'), icon: '📚' }
  ];

  const nav = document.createElement('nav');
  nav.id = 'pdMobileNav';
  nav.className = 'pd-mobile-nav';
  nav.setAttribute('aria-label', 'Mobile Navigation');

  items.forEach((it) => {
    const a = document.createElement('a');
    a.href = it.href;
    a.className = it.match(path) ? 'pd-m-item active' : 'pd-m-item';

    const ic = document.createElement('span');
    ic.className = 'pd-m-icon';
    ic.textContent = it.icon;

    const lb = document.createElement('span');
    lb.className = 'pd-m-lbl';
    lb.textContent = it.label;

    a.appendChild(ic);
    a.appendChild(lb);
    nav.appendChild(a);
  });

  document.body.appendChild(nav);

  // Auto-hide bottom nav while active full-screen CBT exam hall is running
  const cbtShell = document.getElementById('cbtShell');
  if (cbtShell) {
    const obs = new MutationObserver(() => {
      nav.style.display = cbtShell.style.display === 'flex' ? 'none' : '';
    });
    obs.observe(cbtShell, { attributes: true, attributeFilter: ['style'] });
  }
})();