# 实时通话

[路由](../../entrypoints/http/routes/realtime_voice.py)鉴权后，[会话](session.py)按账户互斥。插话同时推进回合与播放代次，丢弃迟到的[回执](contracts.py)。

[通话编排](../../workflows/realtime_voice.py)限制收发队列，连续 PCM 只在内存处理。文字等待接收确认，语音跟踪末帧播放回执。中断时已发首帧的语音按整句写入历史。挂断等待本轮收尾。

验证双端并发、静音、插话、迟到回执和挂断后普通聊天。增量与整段合成分别试听。
