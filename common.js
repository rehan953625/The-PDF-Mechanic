/* Shared UI behaviors: dark/light theme toggle, footer year, and homepage tool filtering */
(function () {
  'use strict';

  function initThemeToggle() {
    var toggle = document.getElementById('themeToggle');
    if (!toggle) return;

    toggle.addEventListener('click', function () {
      var isDark = document.documentElement.classList.toggle('dark');
      try {
        localStorage.setItem('theme', isDark ? 'dark' : 'light');
      } catch (e) {}
    });
  }

  function initFooterYear() {
    var yearEl = document.getElementById('year');
    if (yearEl) {
      yearEl.textContent = String(new Date().getFullYear());
    }
  }

  function initToolCatalogFilter() {
    var grid = document.getElementById('toolsGrid');
    var searchInput = document.getElementById('toolSearch');
    var noResults = document.getElementById('noResults');
    var tabButtons = Array.prototype.slice.call(document.querySelectorAll('.tab-btn'));

    if (!grid || !tabButtons.length) return;

    var toolCards = Array.prototype.slice.call(grid.querySelectorAll('.tool-card'));
    var currentCategory = 'all';

    function renderNoResults(isEmpty) {
      if (!noResults) return;
      if (isEmpty) {
        if (!noResults.firstChild) {
          noResults.innerHTML =
            '<div class="text-5xl text-slate-300 dark:text-slate-600 mb-4">' +
            '<i class="fa-solid fa-magnifying-glass-minus" aria-hidden="true"></i>' +
            '</div>' +
            '<p class="text-slate-500 dark:text-slate-400">No tools found matching your search or filter.</p>';
        }
        noResults.classList.remove('hidden');
      } else {
        noResults.classList.add('hidden');
        if (noResults.firstChild) {
          noResults.innerHTML = '';
        }
      }
    }

    function applyFilters() {
      var query = searchInput ? searchInput.value.trim().toLowerCase() : '';
      var visibleCount = 0;

      for (var i = 0; i < toolCards.length; i++) {
        var card = toolCards[i];
        var searchText = (card.dataset.search || '').toLowerCase();
        var category = card.dataset.cat || 'all';
        var matchesSearch = !query || searchText.indexOf(query) !== -1;
        var matchesCategory = currentCategory === 'all' || category === currentCategory;
        var shouldShow = matchesSearch && matchesCategory;

        card.classList.toggle('hidden', !shouldShow);
        if (shouldShow) visibleCount++;
      }

      renderNoResults(visibleCount === 0);
    }

    function setCategory(cat) {
      currentCategory = cat;
      for (var i = 0; i < tabButtons.length; i++) {
        var btn = tabButtons[i];
        btn.classList.toggle('active', btn.dataset.cat === cat);
      }
      applyFilters();
    }

    for (var i = 0; i < tabButtons.length; i++) {
      tabButtons[i].addEventListener('click', function () {
        setCategory(this.dataset.cat || 'all');
      });
    }

    if (searchInput) {
      searchInput.addEventListener('input', applyFilters);
    }

    try {
      var params = new URLSearchParams(window.location.search);
      var initialQ = params.get('q');
      if (initialQ && searchInput) {
        searchInput.value = initialQ;
        applyFilters();
      }
    } catch (e) {}

    window.setCategory = setCategory;
    window.filterTools = applyFilters;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      initThemeToggle();
      initFooterYear();
      initToolCatalogFilter();
    });
  } else {
    initThemeToggle();
    initFooterYear();
    initToolCatalogFilter();
  }
})();