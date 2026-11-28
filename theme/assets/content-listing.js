if (!customElements.get('content-listing')) {
  customElements.define('content-listing', class extends HTMLElement {
    connectedCallback() {
      this.list = this.querySelector('.cl-slider');
      if (!this.list || this.controller) return;

      this.controller = new AbortController();
      const options = { signal: this.controller.signal };
      const controls = this.querySelector('.cl-controls');
      const previous = controls?.querySelector('[data-step="-1"]');
      const next = controls?.querySelector('[data-step="1"]');
      const update = () => {
        if (!controls) return;
        const max = this.list.scrollWidth - this.list.clientWidth;
        const position = Math.abs(this.list.scrollLeft);
        controls.hidden = max <= 2;
        previous.disabled = position <= 2;
        next.disabled = position >= max - 2;
      };
      const move = (direction) => {
        const item = this.list.firstElementChild;
        if (!item) return;
        const style = getComputedStyle(this.list);
        const step = item.getBoundingClientRect().width + (parseFloat(style.columnGap) || 0);
        const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
        this.list.scrollBy({
          left: direction * step * (style.direction === 'rtl' ? -1 : 1),
          behavior: reduced ? 'instant' : 'smooth'
        });
      };

      previous?.addEventListener('click', () => move(-1), options);
      next?.addEventListener('click', () => move(1), options);
      this.list.addEventListener('scroll', update, { ...options, passive: true });
      this.addEventListener('shopify:block:select', (event) => {
        event.target.closest('.cl-card')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }, options);
      this.observer = new ResizeObserver(update);
      this.observer.observe(this.list);
      update();
    }

    disconnectedCallback() {
      this.controller?.abort();
      this.observer?.disconnect();
      this.controller = undefined;
    }
  });
}
