# IoT 历史数据导出工具

这是一个纯命令行的 Node 脚本，用来把物联平台的历史数据导出成 CSV。

## 它能做什么

- 手动输入 `token`
- 按 `productId` 找设备
- 可以导出这个产品下的全部设备
- 也可以只导出你手动指定的几个 `deviceId`
- 支持输入 1 个或多个 `propertyId`
- 按时间范围分页拉取历史数据
- 直接写出 CSV 文件

## 怎么运行

先确认机器上有 Node.js 18 或更高版本。

```bash
npm start
```

也可以直接运行：

```bash
node index.js
```

## 配置文件

项目根目录下有一个 `config.json`，可以直接改：

```json
{
  "baseUrl": "http://39.105.189.200:9601",
  "pageSize": 100,
  "concurrency": 4
}
```

- `baseUrl`：平台地址
- `pageSize`：每次拉取多少条，最大 100
- `concurrency`：并发数，越大通常越快，但别设太高

环境变量优先级更高：

- `IOT_BASE_URL` 会覆盖 `config.json.baseUrl`
- `IOT_CONCURRENCY` 会覆盖 `config.json.concurrency`

## 交互流程

启动后会按顺序问你这些内容：

1. 输入 `token`
2. 输入 `productId`
3. 选择导出全部设备，还是只导出指定设备
4. 输入一个或多个 `deviceId`，输入 `done` 结束
5. 输入一个或多个 `propertyId`，输入 `done` 结束
6. 输入开始时间和结束时间

### 时间格式

支持这几种写法：

- `2026-05-20 16:50:45`
- `2026-05-20T16:50:45`
- `2026-05-20_16:50:45`

## 输入限制

除了时间外，其他输入只允许这些字符：

- 数字
- 字母
- `-`
- `_`
- `:`
- `：`

如果输错了，脚本会提示你重新输入。

## 导出的 CSV

文件会生成在当前目录，文件名类似：

```bash
iot-history-LQTQZ-TY1QZ-20260521-165000.csv
```

CSV 列包含：

- `deviceId`
- `productId`
- `propertyId`
- `propertyName`
- `timestamp`
- `dataTime`
- `value`

## 小提示

- 如果产品下没有设备，脚本会直接退出
- 如果某个参数在时间范围内没有数据，会跳过
- 导出很慢时，可以适当把 `concurrency` 调大一点
- 如果接口压力大了，就把 `concurrency` 调小一点
