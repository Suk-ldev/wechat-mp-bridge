"""Install the verified public subscription image. No download on login requests."""
from io import BytesIO
from pathlib import Path
import os
import sys
import urllib.parse
import urllib.request

from PIL import Image
import zxingcpp


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def install(source):
    out = Path(__file__).resolve().parent.parent / 'files' / 'subscribe.img'
    limit = 1024 * 1024
    parsed = urllib.parse.urlsplit(source)
    if not parsed.scheme:
        with open(source, 'rb') as local:
            data = local.read(limit + 1)
    elif (parsed.scheme == 'https' and parsed.netloc == 'oss.imsuk.cn'
          and not parsed.query and not parsed.fragment):
        with urllib.request.build_opener(NoRedirect).open(source, timeout=10) as response:
            data = response.read(limit + 1)
    else:
        raise ValueError()
    if not 500 <= len(data) <= limit:
        raise ValueError()
    with Image.open(BytesIO(data)) as image:
        if image.format != 'JPEG' or not 120 <= min(image.size) <= max(image.size) <= 4096:
            raise ValueError()
        decoded = zxingcpp.read_barcodes(image, formats=zxingcpp.BarcodeFormat.QRCode)
    if len(decoded) != 1:
        raise ValueError()
    link = urllib.parse.urlsplit(decoded[0].text)
    if (link.scheme not in ('http','https') or link.netloc != 'weixin.qq.com'
            or not link.path.startswith('/r/')):
        raise ValueError()
    staged = out.with_suffix('.new')
    with staged.open('xb') as handle:
        handle.write(data)
        os.fchmod(handle.fileno(), 0o600)
        if os.geteuid() == 0:
            os.fchown(handle.fileno(), 1000, 1001)
    staged.replace(out)
    print('Verified and installed a WeChat subscription QR image.')


if __name__ == '__main__':
    try:
        install(sys.argv[1])
    except Exception:
        sys.exit('Cannot install the subscription QR image. Check the input and permissions.')
