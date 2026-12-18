"""
提取 RTSP 流中的最新帧，并保存为图像文件。

# 使用ffplay查看RTSP流：
ffplay -rtsp_transport tcp \
       rtsp://admin:123456@192.168.31.19:554/stream1
"""

import os
import asyncio
import time
from typing import Callable, Union

import cv2
import dotenv

dotenv.load_dotenv()


async def latest_each_second_ffmpeg(rtsp_url: str,
                                    interval: float = 1.0,
                                    frame_handler: Callable = None,
                                    save_file: bool = False):
    """使用 FFmpeg 后端读取 RTSP 流
    
    Args:
        rtsp_url: RTSP 流 URL
        interval: 抓帧间隔时间，单位为秒，默认1秒
        frame_handler: 帧处理回调函数，可以是同步或异步函数，默认None
        save_file: 是否保存为文件，默认False
    
    Returns:
        None
    """
    # 使用 FFmpeg 后端
    cap = cv2.VideoCapture(rtsp_url, cv2.CAP_FFMPEG)
    if not cap.isOpened():
        raise RuntimeError("Failed to open RTSP via FFmpeg")

    last_read_time = time.time()  # 上次读取时间戳
    POLL_INTERVAL = 0.025  # 使用较小的间隔来更精确地计时。视频流每秒15帧，采样频率不低于15*2=30Hz
    try:
        while True:
            await asyncio.sleep(POLL_INTERVAL)

            ok, frame = cap.read()  # 返回此刻缓冲中的最新帧

            if not ok:
                print("Failed to read frame")
                continue

            #print("Got frame:", frame.shape)
            current_time = time.time()
            if current_time - last_read_time < interval:
                continue

            if frame_handler:
                # 检查回调函数是否为异步函数
                if asyncio.iscoroutinefunction(frame_handler):
                    # 异步回调函数
                    await frame_handler(frame)
                else:
                    # 同步回调函数
                    frame_handler(frame)

            # 将帧保存为图像文件（同步写操作）
            if save_file:
                cv2.imwrite("latest_frame.jpg", frame)

            print(f"已保存帧，时间戳为：{current_time:.2f} 秒")
            last_read_time = current_time  # 更新上次读取时间戳

    finally:
        cap.release()


async def main():
    rtsp_url = os.getenv("RTSP_URL")
    if not rtsp_url:
        print("请设置环境变量 RTSP_URL")
        return

    await latest_each_second_ffmpeg(rtsp_url, interval=1.0, save_file=True)


if __name__ == "__main__":
    asyncio.run(main())
