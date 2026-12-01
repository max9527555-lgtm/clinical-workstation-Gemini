/* Pure ES5 IE11/legacy IE guard: prevents blank screen or syntax errors in IE. */
(function(){
  var ua = navigator.userAgent || '';
  var isIE = !!document.documentMode || /MSIE |Trident\//.test(ua);
  if (!isIE) return;
  function showNotice() {
    var html = ''
      + '<div style="max-width:560px;margin:48px auto;padding:28px 32px;background:#ffffff;border:1px solid #d5e2d7;border-top:4px solid #45af2a;border-radius:10px;font-family:\'Microsoft YaHei\',SimSun,sans-serif;color:#202b35;line-height:1.8;">'
      + '<h1 style="margin:0 0 12px;font-size:22px;color:#286a19;">请使用 Chrome 或 Edge 浏览器打开</h1>'
      + '<p style="margin:0 0 12px;font-size:15px;">当前正在使用旧版 IE 浏览器。本临床工作站需要离线数据库（IndexedDB）与药品加密组件（WebCrypto），IE 浏览器无法运行这些功能。</p>'
      + '<div style="background:#f6faf6;border:1px solid #d8e9d0;padding:14px 16px;border-radius:8px;font-size:14px;">'
      + '<strong>操作方法：</strong><br>'
      + '1. 本地文件：右键点击工作站网页文件 → 选择“打开方式” → 选择 <strong>Chrome</strong> 或 <strong>Edge</strong>。<br>'
      + '2. 在线网址：复制当前地址栏链接，粘贴到 <strong>Chrome</strong> 或 <strong>Edge</strong> 浏览器打开。<br>'
      + '3. Windows 7 电脑请使用 Chrome 109 或 Edge 109 及以上兼容版本。'
      + '</div>'
      + '</div>';
    document.body.style.background = '#f6f7f9';
    document.body.style.margin = '0';
    document.body.innerHTML = html;
  }
  if (document.body) showNotice();
  else if (window.attachEvent) window.attachEvent('onload', showNotice);
  else {
    document.addEventListener('DOMContentLoaded', showNotice);
    window.addEventListener('load', showNotice);
  }
})();
