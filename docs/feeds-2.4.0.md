# 2.4.0 内置订阅源检查

2026 年 12 月 27 日，在同一测试网络匿名请求内置推荐包和中文精选的公开订阅地址。推荐包 200 个，中文精选 44 个，两个目录共用 26 个地址。去重后的 **218 个地址中，205 个返回了可解析的文章，1 个返回有效的空订阅，12 个暂时未能验证**。

检查范围限于内置目录。使用普通 HTTPS 请求，允许源站的公开跳转，用本项目解析器验证能否读出至少一篇文章。对异常结果进行了复测。结果受到地区、访问策略和测试时间影响，不能代表所有运营商的连接情况，也不表示每个源都在持续更新。

## 更新了哪些地址

- LINUX DO 改用[官方最新话题](https://linux.do/latest.rss)。旧的第三方百科源本次没有返回文章。官方源首次返回 30 条，后续两页也分别返回 30 条，其中有不同的话题。列表会滚动，实际新增数量取决于去重结果。
- 东评西就的旧地址多次返回 404，改用[作者公布](https://dongjunke.cn/feed.html)的新 Atom 地址，本次返回 5 篇。
- 推荐包中 6 条 HTTP 订阅已切换到可用的 HTTPS 地址，包括《科学美国人》、张鑫旭和 MacTalk。Google DeepMind、Etsy、AWS、Stack Overflow、印记等使用已验证的现行地址。虹线在两个目录中统一了末尾斜线。
- Jame.work 原地址多次返回 404，常见的候选地址也没有验证成功。新推荐包改为罗磊的独立博客。已有 Jame.work 订阅保留给原读者自行决定。
- 2.3.2 两个目录去重后共 222 个地址。新版新增了中文精选里的 LINUX DO，合并了跨目录的同源地址。仅对已知的旧公开地址执行升级，跳过远程账户、授权订阅和目标已经存在的情况。升级保留原订阅编号、收藏和已收录文章。

## 需要关注的 13 个地址

| 订阅源 | 检查结果 | 建议 |
| --- | --- | --- |
| arXiv 计算语言学 | HTTP 200，订阅结构有效，当前零条 | 可等下一个论文发布日再刷新 |
| 36氪 | www 地址循环跳转，其他候选返回网页 | 保留原地址。若持续失败，可先看中文精选中的其他商业资讯 |
| CISA、Science 期刊目录 | HTTP 403 | 源站拒绝了测试请求，未确认需要登录 |
| FreeBuf | HTTP 405 | 未验证到可用的同站 RSS 替代地址 |
| 皓子的小站、Nature | 分别返回 HTTP 502、503 | 稍后重试，暂时保留 |
| AI 开发者日报、ZDNET Security、《纽约时报》科学和技术、3Blue1Brown、Y Combinator | 测试环境连接失败，共 6 条 | 请结合当地网络判断。未切换到来历不明的镜像 |

## 全部结果

点击名称可打开订阅地址。标为“可读取”的地址本次返回了至少一篇可解析的文章。

| 序号 | 订阅源 | 所在目录 | 检查结果 |
| ---: | --- | --- | --- |
| 1 | [AI 开发者日报](<https://ainews.liduos.com/rss.xml>) | 推荐包 | 连接失败 |
| 2 | [Anthropic News](<https://rsshub.bestblogs.dev/anthropic/news>) | 推荐包 | 可读取 |
| 3 | [Apple Machine Learning Research](<https://machinelearning.apple.com/rss.xml>) | 推荐包 | 可读取 |
| 4 | [Artificial Intelligence](<https://aws.amazon.com/blogs/machine-learning/feed/>) | 推荐包 | 可读取 |
| 5 | [cs.CL updates on arXiv.org](<https://rss.arxiv.org/rss/cs.CL>) | 推荐包 | 空订阅 |
| 6 | [DeepSeek](<https://wechat2rss.bestblogs.dev/feed/1709da4f538d4ce4fb6d7a8ba1a5a1c297919601.xml>) | 推荐包 | 可读取 |
| 7 | [Google DeepMind News](<https://deepmind.google/blog/rss.xml>) | 推荐包 | 可读取 |
| 8 | [Hugging Face - Blog](<https://huggingface.co/blog/feed.xml>) | 推荐包 | 可读取 |
| 9 | [MIT News - Artificial intelligence](<https://news.mit.edu/rss/topic/artificial-intelligence2>) | 推荐包 | 可读取 |
| 10 | [OpenAI News](<https://openai.com/news/rss.xml>) | 推荐包 | 可读取 |
| 11 | [Simon Willison's Weblog](<https://simonwillison.net/atom/everything/>) | 推荐包 | 可读取 |
| 12 | [The latest research from Google](<https://research.google/blog/rss/>) | 推荐包 | 可读取 |
| 13 | [我爱计算机视觉](<https://wechat2rss.xlab.app/feed/b81ffcfff1107b5265cd7e39de610dc7ca72caf4.xml>) | 推荐包 | 可读取 |
| 14 | [新智元](<https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml>) | 推荐包 | 可读取 |
| 15 | [智谱](<https://wechat2rss.bestblogs.dev/feed/433d2134dca54d80804daf32e8be546155be3300.xml>) | 推荐包 | 可读取 |
| 16 | [机器之心](<https://wechat2rss.bestblogs.dev/feed/8d97af31b0de9e48da74558af128a4673d78c9a3.xml>) | 推荐包 | 可读取 |
| 17 | [腾讯混元](<https://wechat2rss.bestblogs.dev/feed/306ce19a1ca590c9c2df781789e828d1acfa1356.xml>) | 推荐包 | 可读取 |
| 18 | [通义实验室](<https://wechat2rss.bestblogs.dev/feed/4ebee6222ae08705b8aabc9116f0defbcb6b17c6.xml>) | 推荐包 | 可读取 |
| 19 | [量子位](<https://www.qbitai.com/feed>) | 两者 | 可读取 |
| 20 | [Abyss的小屋](<https://www.rsnocsi.cn/feed>) | 推荐包 | 可读取 |
| 21 | [Amiya的书桌](<https://blog.sayori.org/rss.xml>) | 推荐包 | 可读取 |
| 22 | [Android Performance](<https://www.androidperformance.com/atom.xml>) | 推荐包 | 可读取 |
| 23 | [Bboysoul's Blog](<https://www.bboy.app/atom.xml>) | 推荐包 | 可读取 |
| 24 | [Canva - Engineering Blog](<https://www.canva.dev/blog/engineering/feed.xml>) | 推荐包 | 可读取 |
| 25 | [Databricks](<https://www.databricks.com/feed>) | 推荐包 | 可读取 |
| 26 | [Elastic Blog - Elasticsearch, Kibana, and ELK Stack](<https://www.elastic.co/blog/feed>) | 推荐包 | 可读取 |
| 27 | [Engineering at Slack](<https://slack.engineering/feed/>) | 推荐包 | 可读取 |
| 28 | [Eric's Blog](<https://wsdjeg.net/feed.xml>) | 推荐包 | 可读取 |
| 29 | [Etsy Engineering \| Code as Craft](<https://www.etsy.com/codeascraft/rss>) | 推荐包 | 可读取 |
| 30 | [freeCodeCamp Programming Tutorials: Python, JavaScript, Git & More](<https://www.freecodecamp.org/news/rss/>) | 推荐包 | 可读取 |
| 31 | [icodex \| 前端技术博客 \| 专注 React、TypeScript、AI 与性能优化 Blog](<https://icodex.me/atom.xml>) | 推荐包 | 可读取 |
| 32 | [laike9m's blog](<https://laike9m.com/blog/rss/>) | 推荐包 | 可读取 |
| 33 | [LiesAuer's Blog](<https://www.liesauer.net/blog/feed/>) | 推荐包 | 可读取 |
| 34 | [MacTalk-池建强的 Blog](<https://macshuo.com/?feed=rss2>) | 推荐包 | 可读取 |
| 35 | [Martin Fowler](<https://martinfowler.com/feed.atom>) | 推荐包 | 可读取 |
| 36 | [Microsoft Azure Blog](<https://azure.microsoft.com/en-us/blog/feed/>) | 推荐包 | 可读取 |
| 37 | [Netflix TechBlog - Medium](<https://netflixtechblog.com/feed>) | 推荐包 | 可读取 |
| 38 | [Nicksxs's Blog](<https://nicksxs.me/atom.xml>) | 推荐包 | 可读取 |
| 39 | [Node.js Blog](<https://nodejs.org/en/feed/blog.xml>) | 推荐包 | 可读取 |
| 40 | [obaby 𝐢‍𝐧⃝ void](<https://h4ck.org.cn/feed/>) | 推荐包 | 可读取 |
| 41 | [OneV's Den](<https://onevcat.com/feed.xml>) | 推荐包 | 可读取 |
| 42 | [pseudoyu](<https://www.pseudoyu.com/zh/index.xml>) | 推荐包 | 可读取 |
| 43 | [Python Insider](<https://blog.python.org/feeds/posts/default>) | 推荐包 | 可读取 |
| 44 | [Rust Blog](<https://blog.rust-lang.org/feed.xml>) | 推荐包 | 可读取 |
| 45 | [rxliuli blog](<https://blog.rxliuli.com/atom.xml>) | 推荐包 | 可读取 |
| 46 | [RYANUO](<https://ryanuo.cc/sitemap.xml>) | 推荐包 | 可读取 |
| 47 | [Seven's blog](<https://blog.diqigan.cn/atom.xml>) | 推荐包 | 可读取 |
| 48 | [sjdhome](<https://sjdhome.com/atom.xml>) | 推荐包 | 可读取 |
| 49 | [smallyu的博客](<https://smallyu.net/atom.xml>) | 推荐包 | 可读取 |
| 50 | [Spotify Engineering](<https://engineering.atspotify.com/feed/>) | 推荐包 | 可读取 |
| 51 | [Stack Overflow Blog](<https://stackoverflow.blog/feed/>) | 推荐包 | 可读取 |
| 52 | [Stripe Blog](<https://stripe.com/blog/feed.rss>) | 推荐包 | 可读取 |
| 53 | [Supabase Blog](<https://supabase.com/rss.xml>) | 推荐包 | 可读取 |
| 54 | [Taxodium](<https://taxodium.ink/rss.xml>) | 推荐包 | 可读取 |
| 55 | [The Airbnb Tech Blog - Medium](<https://medium.com/feed/airbnb-engineering>) | 推荐包 | 可读取 |
| 56 | [The Cloudflare Blog](<https://blog.cloudflare.com/rss>) | 推荐包 | 可读取 |
| 57 | [The GitHub Blog](<https://github.blog/feed/>) | 推荐包 | 可读取 |
| 58 | [The JetBrains Blog](<https://blog.jetbrains.com/feed/>) | 推荐包 | 可读取 |
| 59 | [The New Stack](<https://thenewstack.io/feed/>) | 推荐包 | 可读取 |
| 60 | [Tianhe Gao](<https://tianheg.co/index.xml>) | 推荐包 | 可读取 |
| 61 | [Tw93 Blog](<https://tw93.fun/feed.xml>) | 推荐包 | 可读取 |
| 62 | [Usubeni Fantasy](<https://ssshooter.com/rss.xml>) | 推荐包 | 可读取 |
| 63 | [Vercel News](<https://vercel.com/atom>) | 推荐包 | 可读取 |
| 64 | [Weishu's Notes](<https://weishu.me/atom.xml>) | 推荐包 | 可读取 |
| 65 | [Yiran's Blog](<https://blog.zhouyiran.link/atom.xml>) | 推荐包 | 可读取 |
| 66 | [东东's Blog](<https://blog.yasking.org/atom.xml>) | 推荐包 | 可读取 |
| 67 | [二丫讲梵](<https://wiki.eryajf.net/rss.xml>) | 推荐包 | 可读取 |
| 68 | [农码生涯，无酒无花 – The coding life, no wine, no shine.](<https://nicrosoft.net/blog/feed/>) | 推荐包 | 可读取 |
| 69 | [千里之豪的格物垛](<https://blog.gadore.top/feed.xml>) | 推荐包 | 可读取 |
| 70 | [卡瓦邦噶](<https://www.kawabangga.com/feed>) | 两者 | 可读取 |
| 71 | [后端技术杂谈](<https://rowkey.cn/atom.xml>) | 推荐包 | 可读取 |
| 72 | [唐巧的博客](<https://blog.devtang.com/atom.xml>) | 推荐包 | 可读取 |
| 73 | [喵喵小站・博客志](<https://www.mmbkz.cn/feed>) | 推荐包 | 可读取 |
| 74 | [夜法之书](<https://blog.17lai.site/atom.xml>) | 推荐包 | 可读取 |
| 75 | [如有乐享](<https://51.ruyo.net/feed>) | 推荐包 | 可读取 |
| 76 | [寒夜雨](<https://www.coderlock.site/index.php/feed/>) | 推荐包 | 可读取 |
| 77 | [张洪Heo](<https://blog.zhheo.com/rss.xml>) | 两者 | 可读取 |
| 78 | [张鑫旭](<https://www.zhangxinxu.com/wordpress/feed/>) | 两者 | 可读取 |
| 79 | [愆伏](<https://www.tortorse.com/atom.xml>) | 推荐包 | 可读取 |
| 80 | [王圆圆 - ICONPIK](<https://blog.iconpik.com/rss/>) | 推荐包 | 可读取 |
| 81 | [王福强](<https://afoo.me/feeds.xml>) | 两者 | 可读取 |
| 82 | [皓子的小站](<https://howiehz.top/rss.xml>) | 推荐包 | HTTP 502 |
| 83 | [粥里有勺糖](<https://sugarat.top/feed.rss>) | 推荐包 | 可读取 |
| 84 | [维基萌](<https://www.wikimoe.com/rss>) | 推荐包 | 可读取 |
| 85 | [老范讲故事｜AI、大模型与商业世界的故事](<https://lukefan.com/feed/>) | 推荐包 | 可读取 |
| 86 | [胡涂说](<https://hutusi.com/feed.xml>) | 两者 | 可读取 |
| 87 | [虹墨空间站](<https://www.imaegoo.com/atom.xml>) | 推荐包 | 可读取 |
| 88 | [豌豆花下猫](<https://pythoncat.top/rss.xml>) | 两者 | 可读取 |
| 89 | [阁子](<https://dfine.tech/atom.xml>) | 推荐包 | 可读取 |
| 90 | [鸟窝](<https://colobu.com/atom.xml>) | 两者 | 可读取 |
| 91 | [黑羽的个人博客](<https://blog.thetbw.xyz/atom.xml>) | 推荐包 | 可读取 |
| 92 | [CISA](<https://www.cisa.gov/news.xml>) | 推荐包 | HTTP 403 |
| 93 | [FreeBuf 网络安全行业门户](<https://www.freebuf.com/feed>) | 推荐包 | HTTP 405 |
| 94 | [Krebs on Security](<https://krebsonsecurity.com/feed/>) | 推荐包 | 可读取 |
| 95 | [Schneier on Security](<https://www.schneier.com/feed/atom/>) | 推荐包 | 可读取 |
| 96 | [Security Affairs](<https://securityaffairs.com/feed>) | 推荐包 | 可读取 |
| 97 | [ZDNET Security](<https://www.zdnet.com/topic/security/rss.xml>) | 推荐包 | 连接失败 |
| 98 | [安全客](<https://api.anquanke.com/data/v1/rss>) | 推荐包 | 可读取 |
| 99 | [腾讯玄武实验室](<https://wechat2rss.xlab.app/feed/923c0e2f33b6d39c8a826a90f185725f0edb10e8.xml>) | 推荐包 | 可读取 |
| 100 | [36氪](<https://www.36kr.com/feed>) | 两者 | 循环跳转 |
| 101 | [Ars Technica](<https://feeds.arstechnica.com/arstechnica/index>) | 推荐包 | 可读取 |
| 102 | [Engadget](<https://www.engadget.com/rss.xml>) | 推荐包 | 可读取 |
| 103 | [IT之家](<https://www.ithome.com/rss/>) | 两者 | 可读取 |
| 104 | [MIT Technology Review](<https://www.technologyreview.com/feed/>) | 推荐包 | 可读取 |
| 105 | [TechCrunch](<https://techcrunch.com/feed/>) | 推荐包 | 可读取 |
| 106 | [The Verge — News](<https://www.theverge.com/rss/index.xml>) | 推荐包 | 可读取 |
| 107 | [WIRED](<https://www.wired.com/feed/rss>) | 推荐包 | 可读取 |
| 108 | [少数派](<https://sspai.com/feed>) | 两者 | 可读取 |
| 109 | [爱范儿](<https://www.ifanr.com/feed>) | 两者 | 可读取 |
| 110 | [AIGC Weekly](<https://quaily.com/op7418/feed/atom>) | 推荐包 | 可读取 |
| 111 | [Golang Weekly](<https://golangweekly.com/rss/>) | 推荐包 | 可读取 |
| 112 | [JavaScript Weekly](<https://javascriptweekly.com/rss/>) | 推荐包 | 可读取 |
| 113 | [Last Week in AI](<https://lastweekin.ai/feed>) | 推荐包 | 可读取 |
| 114 | [The Batch](<https://rsshub.bestblogs.dev/deeplearning/the-batch>) | 推荐包 | 可读取 |
| 115 | [This Week in Rust](<https://this-week-in-rust.org/atom.xml>) | 推荐包 | 可读取 |
| 116 | [潮流周刊](<https://weekly.tw93.fun/rss.xml>) | 两者 | 可读取 |
| 117 | [阮一峰的网络日志](<https://www.ruanyifeng.com/blog/atom.xml>) | 两者 | 可读取 |
| 118 | [AAAS: Science: Table of Contents](<https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=science>) | 推荐包 | HTTP 403 |
| 119 | [BBC News — Science](<https://feeds.bbci.co.uk/news/science_and_environment/rss.xml>) | 推荐包 | 可读取 |
| 120 | [eLife: latest articles](<https://elifesciences.org/rss/recent.xml>) | 推荐包 | 可读取 |
| 121 | [FlowingData](<https://flowingdata.com/feed>) | 推荐包 | 可读取 |
| 122 | [NASA](<https://www.nasa.gov/news-release/feed/>) | 推荐包 | 可读取 |
| 123 | [Nature](<https://www.nature.com/nature.rss>) | 推荐包 | HTTP 503 |
| 124 | [NYT > Science](<https://rss.nytimes.com/services/xml/rss/nyt/Science.xml>) | 推荐包 | 连接失败 |
| 125 | [Phys.org - latest science and technology news stories](<https://phys.org/rss-feed/>) | 推荐包 | 可读取 |
| 126 | [PLOS One](<https://journals.plos.org/plosone/feed/atom>) | 推荐包 | 可读取 |
| 127 | [Quanta Magazine](<https://www.quantamagazine.org/feed/>) | 推荐包 | 可读取 |
| 128 | [Scientific American Content: Global](<https://www.scientificamerican.com/platform/syndication/rss/>) | 推荐包 | 可读取 |
| 129 | [Space \| The Guardian](<https://www.theguardian.com/science/space/rss>) | 推荐包 | 可读取 |
| 130 | [Space – latest in science and technology \| New Scientist](<https://www.newscientist.com/subject/space/feed/>) | 推荐包 | 可读取 |
| 131 | [Al Jazeera – Breaking News, World News and Video from Al Jazeera](<https://www.aljazeera.com/xml/rss/all.xml>) | 推荐包 | 可读取 |
| 132 | [BBC News — News](<https://feeds.bbci.co.uk/news/world/rss.xml>) | 推荐包 | 可读取 |
| 133 | [Cointelegraph.com News](<https://cointelegraph.com/rss/tag/blockchain>) | 推荐包 | 可读取 |
| 134 | [InfoQ — News](<https://feed.infoq.com/>) | 推荐包 | 可读取 |
| 135 | [NPR Topics: World](<https://feeds.npr.org/1004/rss.xml>) | 推荐包 | 可读取 |
| 136 | [NYT > Technology](<https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml>) | 推荐包 | 连接失败 |
| 137 | [ProPublica](<https://www.propublica.org/feeds/propublica/main>) | 推荐包 | 可读取 |
| 138 | [World news \| The Guardian](<https://www.theguardian.com/world/rss>) | 推荐包 | 可读取 |
| 139 | [奇客 Solidot](<https://www.solidot.org/index.rss>) | 两者 | 可读取 |
| 140 | [虎嗅](<https://rss.huxiu.com/>) | 两者 | 可读取 |
| 141 | [钛媒体](<https://www.tmtpost.com/feed>) | 两者 | 可读取 |
| 142 | [61’s life](<https://61.life/feed.xml>) | 推荐包 | 可读取 |
| 143 | [jax](<https://cdjax.com/?feed=rss2>) | 推荐包 | 可读取 |
| 144 | [Velas电波站](<https://www.velasx.com/feed>) | 推荐包 | 可读取 |
| 145 | [拾月的博客](<https://www.skyue.com/feed/>) | 两者 | 可读取 |
| 146 | [阿里云设计中心](<https://wechat2rss.xlab.app/feed/31e04606d37f684059e23a8fd3e05f1db0186495.xml>) | 推荐包 | 可读取 |
| 147 | [Macin](<https://www.macin.org/atom.xml>) | 推荐包 | 可读取 |
| 148 | [知足常乐-水星投资理财的基本意念](<https://mercurychong.blogspot.com/feeds/posts/default>) | 推荐包 | 可读取 |
| 149 | [虹线](<https://1q43.blog/feed/>) | 两者 | 可读取 |
| 150 | [雷蒙三十｜幫助忙碌現代人的聰明工作、好好生活的生產力指南](<https://raymondhouch.com/feed>) | 推荐包 | 可读取 |
| 151 | [ABB00717](<https://blog.abb00717.com/index.xml>) | 推荐包 | 可读取 |
| 152 | [Another Dayu](<https://anotherdayu.com/feed/>) | 推荐包 | 可读取 |
| 153 | [Dort 的博客](<https://blog.dort.me/rss.xml>) | 推荐包 | 可读取 |
| 154 | [happy xiao](<https://happyxiao.com/feed>) | 推荐包 | 可读取 |
| 155 | [Jake blog](<https://jaketao.com/feed/>) | 推荐包 | 可读取 |
| 156 | [罗磊的独立博客](<https://luolei.org/feed>) | 推荐包 | 可读取 |
| 157 | [JustZht's EchoChamber](<https://www.justzht.com/rss/>) | 推荐包 | 可读取 |
| 158 | [M-x Chris-An-Emacser](<https://chriszheng.science/atom.xml>) | 推荐包 | 可读取 |
| 159 | [SEISAMUSE](<https://www.seis-jun.xyz/atom.xml>) | 推荐包 | 可读取 |
| 160 | [Shuibaco • 水八口](<https://shuiba.co/feed>) | 推荐包 | 可读取 |
| 161 | [WSH](<https://www.wsh233.cn/feed.xml>) | 推荐包 | 可读取 |
| 162 | [一派胡言](<https://yipai.me/feed>) | 两者 | 可读取 |
| 163 | [不吐不快](<https://mianao.info/atom.xml>) | 推荐包 | 可读取 |
| 164 | [卢昌海个人主页](<https://www.changhai.org/feed.xml>) | 两者 | 可读取 |
| 165 | [印记](<https://yinji.org/feed.xml>) | 两者 | 可读取 |
| 166 | [四喜丸子](<https://fourhappylions.com/index.xml>) | 推荐包 | 可读取 |
| 167 | [如鱼饮水](<https://wangjiezhe.com/atom.xml>) | 推荐包 | 可读取 |
| 168 | [局域自由博客](<https://localfreedom.pages.dev/index.xml>) | 推荐包 | 可读取 |
| 169 | [廊桥遗梦](<https://blog.moran.im/rss.xml>) | 推荐包 | 可读取 |
| 170 | [梅之夏](<https://blog.mcenahle.page/feed.xml>) | 推荐包 | 可读取 |
| 171 | [涵哲子居](<https://iluc.cn/rss.xml>) | 推荐包 | 可读取 |
| 172 | [祝融说](<https://zhurongshuo.com/index.xml>) | 两者 | 可读取 |
| 173 | [資工小廢物 - JN](<https://blog.giveanornot.com/index.xml>) | 推荐包 | 可读取 |
| 174 | [闲人LIFE](<https://www.xianrenlife.com/feeds/posts/default>) | 推荐包 | 可读取 |
| 175 | [Hacker News](<https://news.ycombinator.com/rss>) | 推荐包 | 可读取 |
| 176 | [LINUX DO · 最新话题](<https://linux.do/latest.rss>) | 两者 | 可读取 |
| 177 | [Lobsters](<https://lobste.rs/rss>) | 推荐包 | 可读取 |
| 178 | [NixOS Development](<https://discourse.nixos.org/c/dev/14.rss?order=created>) | 推荐包 | 可读取 |
| 179 | [V2EX · 技术](<https://www.v2ex.com/feed/tab/tech.xml>) | 两者 | 可读取 |
| 180 | [KAIX.IN](<https://kaix.in/feed/>) | 推荐包 | 可读取 |
| 181 | [Maohang Gao's Blog](<https://kangaroogao.com/atom.xml>) | 推荐包 | 可读取 |
| 182 | [ShineKid](<https://shinekid.com/feed/>) | 推荐包 | 可读取 |
| 183 | [Tripper Press - Take Photo, Think Seriously.](<https://tripper.press/atom.xml>) | 推荐包 | 可读取 |
| 184 | [东评西就](<https://dongjunke.cn/feed/atom-9k3q.xml>) | 推荐包 | 可读取 |
| 185 | [先生制造](<https://wechat2rss.xlab.app/feed/313326d41db4f54b1cc09e7c986a5ac4e5f88ca0.xml>) | 推荐包 | 可读取 |
| 186 | [赫赫文王](<https://kqh.me/index.xml>) | 推荐包 | 可读取 |
| 187 | [静风说](<https://www.jfsay.com/feed>) | 两者 | 可读取 |
| 188 | [3Blue1Brown](<https://www.youtube.com/feeds/videos.xml?channel_id=UCYO_jab_esuFRV4b17AJtAw>) | 推荐包 | 连接失败 |
| 189 | [Y Combinator](<https://www.youtube.com/feeds/videos.xml?channel_id=UCcefcZRL2oaA_uBNeo5UOWg>) | 推荐包 | 连接失败 |
| 190 | [Darknet Diaries](<https://feeds.megaphone.fm/darknetdiaries>) | 推荐包 | 可读取 |
| 191 | [Hanselminutes with Scott Hanselman](<https://feeds.simplecast.com/gvtxUiIf>) | 推荐包 | 可读取 |
| 192 | [Invest Like the Best with Patrick O'Shaughnessy](<https://investlikethebest.libsyn.com/rss>) | 推荐包 | 可读取 |
| 193 | [What's Next｜科技早知道](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/5e74b52c418a84a046ecaceb>) | 推荐包 | 可读取 |
| 194 | [半拿铁 \| 商业沉浮录](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/62382c1103bea1ebfffa1c00>) | 推荐包 | 可读取 |
| 195 | [声动早咖啡](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/60de7c003dd577b40d5a40f3>) | 推荐包 | 可读取 |
| 196 | [忽左忽右](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/5e4ee557418a84a0466737b7>) | 推荐包 | 可读取 |
| 197 | [文化有限](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/5e4515bd418a84a046e2b11a>) | 推荐包 | 可读取 |
| 198 | [晚点聊 LateTalk](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/61933ace1b4320461e91fd55>) | 推荐包 | 可读取 |
| 199 | [知行小酒馆](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/6013f9f58e2f7ee375cf4216>) | 推荐包 | 可读取 |
| 200 | [硅谷101 — Podcast](<https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/5e5c52c9418a84a04625e6cc>) | 推荐包 | 可读取 |
| 201 | [小众软件](<https://www.appinn.com/feed/>) | 中文精选 | 可读取 |
| 202 | [超能网](<https://www.expreview.com/feed>) | 中文精选 | 可读取 |
| 203 | [雷科技](<https://www.leikeji.com/rss>) | 中文精选 | 可读取 |
| 204 | [异次元软件世界](<https://feed.iplaysoft.com/>) | 中文精选 | 可读取 |
| 205 | [机核](<https://www.gcores.com/rss>) | 中文精选 | 可读取 |
| 206 | [人人都是产品经理](<https://www.woshipm.com/feed>) | 中文精选 | 可读取 |
| 207 | [动点科技](<https://cn.technode.com/feed/>) | 中文精选 | 可读取 |
| 208 | [科学空间](<https://kexue.fm/feed>) | 中文精选 | 可读取 |
| 209 | [美团技术团队](<https://tech.meituan.com/rss.xml>) | 中文精选 | 可读取 |
| 210 | [程序员的喵](<https://catcoding.me/atom.xml>) | 中文精选 | 可读取 |
| 211 | [槽边往事](<https://www.hecaitou.com/feeds/posts/default>) | 中文精选 | 可读取 |
| 212 | [月光博客](<https://www.williamlong.info/rss.xml>) | 中文精选 | 可读取 |
| 213 | [故事FM](<https://feeds.storyfm.cn/storyfm.xml>) | 中文精选 | 可读取 |
| 214 | [疯投圈](<https://crazy.capital/feed>) | 中文精选 | 可读取 |
| 215 | [枫言枫语](<https://justinyan.me/feed/podcast>) | 中文精选 | 可读取 |
| 216 | [字谈字畅](<https://www.thetype.com/typechat/feed/>) | 中文精选 | 可读取 |
| 217 | [津津乐道](<https://feeds.daopub.com/all.xml>) | 中文精选 | 可读取 |
| 218 | [迟早更新](<https://podcast.weareones.com/feed.xml>) | 中文精选 | 可读取 |
