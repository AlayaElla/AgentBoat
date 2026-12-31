"""Decode only staged animation files and compose locally extracted frames."""
import bisect
import io
import json
import math
import sys

from PIL import Image, ImageDraw, ImageFont, ImageOps


def inline_copy(limit):
    with Image.open("source", formats=["PNG", "JPEG", "WEBP", "GIF"]) as original:
        if original.width * original.height > 60000000:
            raise ValueError()
        original.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
        frame = ImageOps.exif_transpose(original).convert("RGBA")
        matte = Image.new("RGB", frame.size, "white")
        matte.paste(frame, mask=frame.getchannel("A"))
        for edge in (2048, 1750, 1440, 1080, 800):
            matte.thumbnail((edge, edge), Image.Resampling.LANCZOS)
            for quality in (94, 90, 86, 82):
                output = io.BytesIO()
                matte.save(output, "JPEG", quality=quality, optimize=True)
                if output.tell() <= limit:
                    with open("inline.jpg", "wb") as target:
                        target.write(output.getbuffer())
                    return
        raise ValueError()


def grid(frames, samples):
    cols = math.ceil(math.sqrt(len(samples)))
    rows = math.ceil(len(samples) / cols)
    width = 456
    height = max(180, min(640, round(width * frames[0].height / frames[0].width)))
    board = Image.new("RGB", (width * cols, (height + 36) * rows), "#151923")
    draw = ImageDraw.Draw(board)
    try:
        font = ImageFont.load_default(size=21)
    except TypeError:
        font = ImageFont.load_default()
    for i, (frame, sample) in enumerate(zip(frames, samples)):
        x = i % cols * width
        y = i // cols * (height + 36)
        frame.thumbnail((width - 4, height - 4), Image.Resampling.LANCZOS)
        board.paste(frame, (x + (width - frame.width) // 2, y + (height - frame.height) // 2),
                    frame if frame.mode == "RGBA" else None)
        draw.rectangle((x, y + height, x + width, y + height + 35), fill="#080c15")
        text = "#{frameIndex} | {timestampSec:.3f}s".format(**sample)
        draw.text((x + 14, y + height + 5), text, fill="white", font=font)
    board.save("review.png")


def nearest(times, value):
    i = bisect.bisect_left(times, value)
    if i == 0 or (i < len(times) and times[i] - value < value - times[i - 1]):
        return i
    return i - 1


def frame_times(im):
    # WebP ANMF carries the exact per-frame delay in milliseconds. Skipping
    # payloads avoids decoding a long animation twice just to select frames.
    elapsed = 0
    times = []
    if im.format == "WEBP" and im.n_frames > 1:
        with open("source", "rb") as source:
            source.seek(12)
            while header := source.read(8):
                size = int.from_bytes(header[4:], "little")
                end = source.tell() + size + size % 2
                if header[:4] == b"ANMF":
                    times.append(elapsed / 1000)
                    elapsed += int.from_bytes(source.read(16)[12:15], "little")
                source.seek(end)
        if len(times) == im.n_frames:
            return times, elapsed / 1000
    elapsed = 0
    times = []
    for i in range(im.n_frames):
        im.seek(i)
        im.load()
        times.append(elapsed / 1000)
        elapsed += im.info.get("duration", 0)
    return times, elapsed / 1000


def animate(args):
    with Image.open("source", formats=["WEBP", "GIF"]) as im:
        count = im.n_frames
        if count > 100000 or im.width * im.height > 50000000:
            raise ValueError()
        times, duration = frame_times(im)
        meta = dict(width=im.width, height=im.height, frameCount=count,
                    durationSec=duration, fps=count / duration if duration else 0,
                    animated=count > 1, format=im.format.lower())
        if args["mode"] == "metadata":
            return meta
        start, end = args.get("startSec", 0), args.get("endSec", duration)
        if (end > duration or (duration and start >= duration) or start > duration or args.get("timestampSec", 0) > duration
                or args.get("frameIndex", 0) >= count):
            return dict(rangeError=True)
        if args["mode"] == "frame":
            indexes = [args.get("frameIndex", nearest(times, args.get("timestampSec", 0)))]
        else:
            n = args.get("frames", 9)
            if not duration:
                indexes = [round((count - 1) * i / (n - 1)) for i in range(n)]
            else:
                indexes = [nearest(times, start + (end - start) * i / (n - 1)) for i in range(n)]
                if end == duration:
                    indexes[-1] = count - 1
        samples = [dict(frameIndex=i, timestampSec=times[i]) for i in indexes]
        frames = []
        for i in indexes:
            im.seek(i)
            frame = im.convert("RGBA")
            if len(indexes) == 1:
                frame.save("review.png")
            else:
                frame.thumbnail((456, 640), Image.Resampling.LANCZOS)
                frames.append(frame)
        if frames:
            grid(frames, samples)
        return dict(meta, samples=samples)


if __name__ == "__main__":
    options = json.loads(sys.argv[1])
    if "inlineLimit" in options:
        inline_copy(options["inlineLimit"])
    elif "samples" in options:
        grid([Image.open(f"tile{i}.png") for i in range(len(options["samples"]))], options["samples"])
    else:
        print(json.dumps(animate(options)))
