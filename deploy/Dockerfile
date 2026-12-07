# 内网部署镜像：只含 index.html 与 nginx 配置（响应头见 headers.conf）。
# 在仓库根目录构建：  docker build -f deploy/Dockerfile -t qrprint .
FROM nginx:1.29-alpine@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de
RUN rm -f /etc/nginx/conf.d/default.conf /usr/share/nginx/html/*
COPY deploy/nginx.conf /etc/nginx/conf.d/qrprint.conf
COPY deploy/headers.conf /etc/nginx/qrprint-headers.conf
COPY index.html /usr/share/nginx/html/index.html
EXPOSE 8080
