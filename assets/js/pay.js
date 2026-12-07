// The checkout page (pay.html?s=slug): shows only the amount and the accepted cards, then one
// button that makes the order on the server and opens Kashier's secure payment page.
// The price shown comes from the database; the server charges the database price whatever
// this page shows. No book name or details appear here.
(function () {
  window.PAGE_STARTED = true;
  const { esc, uiIcon: ic } = window;
  const root = document.getElementById('app');
  const slug = (new URLSearchParams(location.search).get('s') || '').toLowerCase();
  const ORDERS_KEY = 'miftah_my_orders';
  let post = null;
  let paying = false;

  // "1000 جنيه": whole pounds with no decimals or separators, so nobody misreads the amount.
  const money = n => {
    const v = Math.round((Number(n) || 0) * 100) / 100;
    return `${Number.isInteger(v) ? String(v) : v.toFixed(2)} جنيه`;
  };

  function fail(title, text) {
    root.innerHTML = `<div class="pay-card pay-msg">${ic('x', 34)}<h1>${esc(title)}</h1><p class="muted">${esc(text)}</p>
      <a class="btn primary" href="/">تصفح الكتب</a></div>`;
  }

  function render(error) {
    const total = money(post.price);
    root.innerHTML = `
      <div class="pay-grid">
        <section class="pay-card pay-sum" aria-labelledby="sumTitle">
          <h1 id="sumTitle">${ic('file', 20)} ملخص الدفع</h1>
          <dl class="pay-lines">
            <div><dt>المبلغ</dt><dd>${esc(total)}</dd></div>
            <div><dt>العملة</dt><dd>جنيه مصري (EGP)</dd></div>
            <div><dt>رسوم إضافية</dt><dd>بدون رسوم</dd></div>
            <div class="pay-total"><dt>الإجمالي المطلوب</dt><dd>${esc(total)}</dd></div>
          </dl>
          <ul class="pay-trust">
            <li>${ic('lock', 16)} اتصال مشفّر وآمن</li>
            <li>${ic('check', 16)} تأكيد الدفع أوتوماتيك</li>
            <li>${ic('download', 16)} التحميل يفتح فورًا بعد الدفع</li>
          </ul>
        </section>
        <section class="pay-card pay-method" aria-labelledby="methodTitle">
          <h2 id="methodTitle">طريقة الدفع</h2>
          <div class="pay-option on" role="radio" aria-checked="true" tabindex="0">
            <span class="pay-radio" aria-hidden="true"></span>
            <span class="pay-option-txt"><b>بطاقة بنكية</b><small>فيزا أو ماستركارد</small></span>
            ${window.payLogos()}
          </div>
          <button class="buy-btn pay-now" type="button" data-pay ${paying ? 'disabled' : ''}>
            ${paying ? '<span class="spinner" aria-hidden="true"></span> جاري التحويل لبوابة الدفع...' : `${ic('lock', 20)} ادفع الآن · ${esc(total)}`}
          </button>
          ${error ? `<p class="form-err" role="alert">${esc(error)}</p>` : ''}
          <p class="pay-note">${ic('external', 15)}<span>هيتم تحويلك لصفحة الدفع الآمنة الخاصة ببوابة <b>Kashier</b> علشان تكتب بيانات الكارت. بيانات الكارت مش بتوصل لموقعنا خالص.</span></p>
          <a class="pay-back" href="/${esc(slug)}">${ic('arrow', 15)} رجوع</a>
        </section>
      </div>`;
  }

  function rememberOrder(o) {
    const list = window.store.get(ORDERS_KEY, []).filter(x => x.id !== o.id);
    list.unshift(o);
    window.store.set(ORDERS_KEY, list.slice(0, 50));
  }

  async function pay() {
    if (paying) return;
    paying = true; render();
    try {
      const res = await window.DB.checkout(slug, {});
      rememberOrder({ id: res.order, token: res.token, slug, title: post.title, at: new Date().toISOString() });
      location.href = res.url;
      // Back from Kashier with the browser's Back button: the page is ready to try again.
      setTimeout(() => { paying = false; render(); }, 8000);
    } catch (e) {
      paying = false;
      render(e.message || 'حصلت مشكلة. حاول تاني.');
    }
  }

  root.addEventListener('click', e => { if (e.target.closest('[data-pay]')) pay(); });
  window.addEventListener('pageshow', ev => { if (ev.persisted && post) { paying = false; render(); } });

  async function init() {
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(slug)) return fail('الرابط غير صحيح', 'ارجع لصفحة الكتاب واضغط "اشترِ الآن" تاني.');
    try { post = await window.DB.getPost(slug); }
    catch (e) { return fail('تعذر الاتصال', 'تأكد من الإنترنت وحاول تاني.'); }
    if (!post || !post.paid || !(Number(post.price) > 0) || post.expired) return fail('غير متاح للشراء', 'المنتج ده مش متاح للبيع دلوقتي.');
    render();
  }
  init();
})();
