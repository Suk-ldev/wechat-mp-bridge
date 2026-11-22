// 极简 XML 读写。这里只处理微信的明文文本消息和被动文本回复，
// 字段固定且都是 CDATA，用正则就够，不必引 XML 解析器。

function cdata(value) {
  return String(value || '')
    .replace(/^<!\[CDATA\[/i, '')
    .replace(/\]\]>$/, '')
    .trim();
}

// 取 <name>…</name> 的内容（剥掉 CDATA）。取不到返回空串。
export function field(xml, name) {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return match ? cdata(match[1]) : '';
}

function escape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// 被动文本回复：收发方对调。空文本表示「收到，不回复」。
export function buildTextReply(toUser, fromUser, content) {
  if (!content) return '';
  const ts = Math.floor(Date.now() / 1000);
  return (
    '<xml>' +
    `<ToUserName><![CDATA[${toUser}]]></ToUserName>` +
    `<FromUserName><![CDATA[${fromUser}]]></FromUserName>` +
    `<CreateTime>${ts}</CreateTime>` +
    '<MsgType><![CDATA[text]]></MsgType>' +
    `<Content><![CDATA[${escape(content)}]]></Content>` +
    '</xml>'
  );
}
