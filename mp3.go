package main

import (
	"io"
	"os"
	"time"

	"github.com/tcolgate/mp3"
)

// 逐帧读 MPEG 帧头并累加每帧真实时长（不依赖文件大小估算，无需 ffprobe）
func mp3Duration(path string) (int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	d := mp3.NewDecoder(f)
	var fr mp3.Frame
	var skipped int
	var total time.Duration
	frames := 0
	for {
		err := d.Decode(&fr, &skipped)
		if err == io.EOF {
			break
		}
		if err != nil {
			return 0, err
		}
		total += fr.Duration()
		frames++
	}
	if frames == 0 {
		return 0, os.ErrInvalid
	}
	return total.Milliseconds(), nil
}
