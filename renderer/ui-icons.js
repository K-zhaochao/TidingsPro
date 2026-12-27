// Only local path data is used here. Buttons and labels supply accessible names.
(() => {
  const paths = {
    sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16m7-11-3 3 3 3',
    close: 'm6 6 12 12M18 6 6 18',
    general: 'M3 6h9m4 0h5M3 12h3m4 0h11M3 18h11m4 0h3M16 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0M10 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    appearance: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M12 3v18M16 5v14M19 7v10',
    integrations: 'M9 14a5 5 0 0 1 .5-6.5l3-3a5 5 0 0 1 7 7L17 14M15 10a5 5 0 0 1-.5 6.5l-3 3a5 5 0 0 1-7-7L7 10',
    aiProviders: 'M5 4h14a2 2 0 0 1 2 2v4H3V6a2 2 0 0 1 2-2ZM3 14h18v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM7 7h1m-1 10h1',
    ai: 'M10 4c.9 5.7 2.5 7.6 8 9-5.5 1.4-7.1 3.3-8 9-.9-5.7-2.5-7.6-8-9 5.5-1.4 7.1-3.3 8-9ZM18 2v6m-3-3h6',
    syncAccounts: 'M3 10a9 9 0 0 1 15-4l2 2m0-5v5h-5M21 14a9 9 0 0 1-15 4l-2-2m0 5v-5h5',
    data: 'M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0',
    shortcut: 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
    feeds: 'M4 4a16 16 0 0 1 16 16M4 10a10 10 0 0 1 10 10M7 18.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z',
    about: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0ZM12 11v5m0-9v.5',
    favorite: 'M12 3l2.8 5.8 6.5.9-4.7 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.7-4.5 6.5-.9Z',
    notes: 'M13 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8M17.5 3.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z',
    radar: 'M20.7 10a9 9 0 1 1-6.7-6.7M16.8 11a5 5 0 1 1-3.8-3.8M12 12l8.5-8.5M13 12a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
    chevron: 'm9 5 7 7-7 7',
    search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 5 5',
    globe: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M3 12h18M12 3c5 4 5 14 0 18-5-4-5-14 0-18Z',
    language: 'M2 5h12M8 2v3m3 0a15 15 0 0 1-8 12M5 9q2 4 6 6m1 6 5-13 5 13m-8-4h6',
    launch: 'M12 2v9m-5-6a9 9 0 1 0 10 0',
    folder: 'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
    performance: 'M4 18a9.5 9.5 0 1 1 16 0ZM12 14l5-6M6 12h1M9 8l-.5-1',
    calendar: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM7 3v4m10-4v4M3 10h18m-14 5h3',
    check: 'm4 12 5 5L20 6',
    hide: 'M3 3l18 18M10 5a12 12 0 0 1 12 7l-3 4M6 6a15 15 0 0 0-4 6q5 9 14 6M9 9a4 4 0 0 0 6 6',
    eye: 'M2 12q10-14 20 0-10 14-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    layout: 'M3 4h18v16H3ZM9 4v16m0-10h12',
    clock: 'M21 12a9 9 0 1 0-18 0 9 9 0 1 0 18 0M12 7v5l4 2',
    list: 'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11',
    message: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-6 3v-3H3V6a2 2 0 0 1 2-2Zm2 5h10M7 13h6',
    plus: 'M5 12h14M12 5v14',
    minus: 'M5 12h14',
    book: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
    document: 'M5 3h10l4 4v14H5ZM14 3v5h5M9 12h6m-6 4h4',
    download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
    upload: 'M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4',
    trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 5v5m4-5v5',
    local: 'M3 4h18v13H3ZM8 21h8m-4-4v4'
  };
  window.tidingsIcon = (name, size = 18) => {
    const d = Object.hasOwn(paths, name) ? paths[name] : paths.general;
    return `<svg class="ui-icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
  };
})();
