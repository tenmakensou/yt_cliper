const express = require('express');
const cors = require('cors');
const ytdl = require('ytdl-core');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Point fluent-ffmpeg to the bundled binary
ffmpeg.setFfmpegPath(ffmpegPath);

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Temporary directory for downloaded source videos and processed clips
const TMP_DIR = path.join(__dirname, 'tmp');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR);

// In-memory session store: { sessionId: { videoPath, title, duration, formats } }
const sessions = new Map();

/**
 * POST /api/fetch
 * Body: { url: string }
 * Downloads the YouTube video to a temp file and returns metadata.
 */
app.post('/api/fetch', async (req, res) => {
  const { url } = req.body;

  if (!url || !ytdl.validateURL(url)) {
    return res.status(400).json({ error: 'Invalid YouTube URL' });
  }

  try {
    const info = await ytdl.getInfo(url);

    // Prefer a progressive MP4 (video + audio combined) for compatibility
    const format = ytdl.chooseFormat(info.formats, {
      quality: 'highest',
      filter: 'audioandvideo',
    });

    if (!format) {
      return res.status(500).json({ error: 'No combined audio/video format found' });
    }

    const sessionId = crypto.randomBytes(8).toString('hex');
    const videoPath = path.join(TMP_DIR, `${sessionId}.mp4`);

    // Stream the YouTube video to disk
    await new Promise((resolve, reject) => {
      const stream = ytdl(url, { format });
      const writeStream = fs.createWriteStream(videoPath);

      stream.pipe(writeStream);
      stream.on('error', reject);
      writeStream.on('finish', resolve);
    });

    sessions.set(sessionId, {
      videoPath,
      title: info.videoDetails.title,
      duration: parseInt(info.videoDetails.lengthSeconds, 10),
      formats: info.formats,
    });

    res.json({
      sessionId,
      title: info.videoDetails.title,
      duration: parseInt(info.videoDetails.lengthSeconds, 10),
    });
  } catch (err) {
    console.error('Fetch error:', err);
    res.status(500).json({ error: `Failed to fetch video: ${err.message}` });
  }
});

/**
 * POST /api/clip
 * Body: {
 *   sessionId: string,
 *   start: number,      // seconds
 *   end: number,        // seconds
 *   aspectRatio: string,// e.g. "16:9", "9:16", "1:1", "4:5"
 *   format: string      // "mp4" | "webm" | "gif"
 * }
 * Trims and crops the video, returns a download URL.
 */
app.post('/api/clip', async (req, res) => {
  const { sessionId, start, end, aspectRatio, format } = req.body;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({ error: 'Session not found. Fetch the video first.' });
  }

  if (start < 0 || end <= start || end > session.duration) {
    return res.status(400).json({ error: 'Invalid time range' });
  }

  const outputId = crypto.randomBytes(8).toString('hex');
  const outputExt = format === 'gif' ? 'gif' : format === 'webm' ? 'webm' : 'mp4';
  const outputPath = path.join(TMP_DIR, `${outputId}.${outputExt}`);

  // Parse aspect ratio (e.g. "16:9" → 16, 9)
  const [ratioW, ratioH] = aspectRatio.split(':').map(Number);

  // Determine target dimensions based on a 1080p baseline
  let targetW, targetH;
  if (ratioW >= ratioH) {
    targetW = 1920;
    targetH = Math.round((1920 * ratioH) / ratioW);
  } else {
    targetH = 1920;
    targetW = Math.round((1920 * ratioW) / ratioH);
  }

  // Ensure dimensions are even (FFmpeg requires even values for many codecs)
  targetW = Math.floor(targetW / 2) * 2;
  targetH = Math.floor(targetH / 2) * 2;

  // Build FFmpeg command
  let command = ffmpeg(session.videoPath)
    .setStartTime(start)
    .setDuration(end - start)
    .videoFilters([
      // Scale to cover the target frame, then crop to exact dimensions
      `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase`,
      `crop=${targetW}:${targetH}`,
    ])
    .outputOptions(['-preset fast', '-crf 23']);

  if (format === 'gif') {
    command = command
      .outputOptions(['-vf', `fps=15,scale=${targetW}:${targetH}:flags=lanczos`])
      .toFormat('gif');
  } else if (format === 'webm') {
    command = command
      .videoCodec('libvpx-vp9')
      .audioCodec('libopus')
      .outputOptions(['-b:v 1M', '-b:a 128k']);
  } else {
    command = command
      .videoCodec('libx264')
      .audioCodec('aac')
      .outputOptions(['-movflags +faststart']);
  }

  command
    .on('end', () => {
      res.json({
        downloadUrl: `/api/download/${outputId}.${outputExt}`,
        filename: `${session.title.replace(/[^a-zA-Z0-9]/g, '_')}_${start}-${end}.${outputExt}`,
        width: targetW,
        height: targetH,
      });
    })
    .on('error', (err) => {
      console.error('FFmpeg error:', err);
      res.status(500).json({ error: `Processing failed: ${err.message}` });
    })
    .save(outputPath);
});

/**
 * GET /api/download/:filename
 * Streams the processed clip to the browser.
 */
app.get('/api/download/:filename', (req, res) => {
  const filePath = path.join(TMP_DIR, req.params.filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  res.download(filePath, req.query.name || req.params.filename);
});

/**
 * Cleanup: remove temp files older than 1 hour
 */
setInterval(() => {
  const now = Date.now();
  fs.readdir(TMP_DIR, (err, files) => {
    if (err) return;
    files.forEach((file) => {
      const filePath = path.join(TMP_DIR, file);
      fs.stat(filePath, (err, stats) => {
        if (!err && now - stats.mtimeMs > 3600000) {
          fs.unlink(filePath, () => {});
        }
      });
    });
  });
}, 600000);

app.listen(PORT, () => {
  console.log(`YouTube Clipper running at http://localhost:${PORT}`);
});