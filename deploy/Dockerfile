# 内网部署镜像：只含 index.html 与 nginx 配置（响应头见 headers.conf）。
# 在仓库根目录构建：  docker build -f deploy/Dockerfile -t qrprint .
FROM nginx:1.31-alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8
RUN rm -f /etc/nginx/conf.d/default.conf /usr/share/nginx/html/*
COPY deploy/nginx.conf /etc/nginx/conf.d/qrprint.conf
COPY deploy/headers.conf /etc/nginx/qrprint-headers.conf
COPY index.html /usr/share/nginx/html/index.html
EXPOSE 8080
