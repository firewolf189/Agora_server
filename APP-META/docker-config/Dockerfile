# alios8 底（glibc 2.28+）+ node 22.13.0 运行时镜像
# 配方抄自 node/base-image 仓库 dist/Dockerfile-aliOS8-nodejs（NODE_VERSION 改 22.13.0，
# node:sqlite 硬依赖 node>=22.13）；alios7-nodejs:1.0 的 alinode 上不了 22，应用启动即崩。
FROM hub.docker.alibaba-inc.com/ali/os:8u

ENV NODE_VERSION 22.13.0
ENV JAVA_HOME /opt/taobao/java
ENV DISABLE_ALIMESH true

# VipServer挂载到宿主机目录
VOLUME /home/a/vipsrv-dns/vipsrv-cache /home/admin/vipsrv-failover
# Begg使用的挂载目录
VOLUME /home/admin/conf /home/admin/.node-diamond-client-cache /home/admin/mtop_api_repo
# midway5使用的挂载目录
VOLUME /home/admin/.nodejs-cache /home/admin/.node_hsf_config_snapshots
# ilogtail 使用的挂载目录
VOLUME /home/admin/.ilogtail

RUN mkdir -p /home/admin/cai/bin /home/admin/cai/conf

RUN yum install -b current -y ali-sls-ilogtail bind-utils patch t-midware-vipserver-dnsclient taobao-cronolog tsar tengine-proxy && \
    yum install -b test -y nodejs-appctl && \
    rpm -ivh --nodeps http://yum.tbsite.net/taobao/7/noarch/current/alinode-commands/alinode-commands-1.0.4-541204.el7.noarch.rpm && \
    sh -c 'export ARCH=$(arch); \
    if [ $ARCH = "aarch64" ]; then \
        curl -sSL https://anpm.alibaba-inc.com/mirrors/node/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.gz | tar mzx --strip 1 -C /usr/; \
    else \
        curl -sSL https://anpm.alibaba-inc.com/mirrors/node/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz | tar mzx --strip 1 -C /usr/; \
    fi' && \
    npm install --registry=https://registry.anpm.alibaba-inc.com -g tnpm && \
    yum clean all
# nodejsctl 的 NODE_BIN 写死 /usr/local/bin/node；alios8 配方把 node 装在 /usr/bin，补软链。
RUN ln -sf /usr/bin/node /usr/local/bin/node && ln -sf /usr/bin/npm /usr/local/bin/npm

# 修改 ilogtail config   https://www.atatech.org/articles/100707
RUN sed -i '/^.*"\(user_config_file_path\|check_point_filename\)"\s*:.*$/d' /usr/local/ilogtail/ilogtail_config.json && \
  sed -i '2i\ \ \ \ "check_point_filename" : "/home/admin/.ilogtail/logtail_check_point",' /usr/local/ilogtail/ilogtail_config.json && \
  sed -i '2i\ \ \ \ "user_config_file_path" : "/home/admin/.ilogtail/user_log_config.json",' /usr/local/ilogtail/ilogtail_config.json

RUN cp -RL /opt/taobao/tengine/bin /home/admin/cai && \
    cp -RL /opt/taobao/tengine/conf /home/admin/cai && \
    chown -R admin:admin /home/admin/cai/bin/* /home/admin/cai/conf/*

# replace default nginx config（与官方 alios8 配方一致的三个文件，见 environment/cai/conf/alios8/）
COPY --chown=admin:admin environment/cai/conf/alios8/nginx-proxy.conf environment/cai/conf/alios8/server.conf environment/cai/conf/alios8/services.conf /home/admin/cai/conf/

# fix sudo
RUN chown root:root /usr/bin/sudo && chmod 4755 /usr/bin/sudo

# ---- 应用部分（沿用原 alios7 模板） ----
ARG ENV_TYPE
ENV APP_NAME agora-server
ENV ENV_TYPE ${ENV_TYPE}
ENV SCRIPT_ENTRY=nodejsctl
RUN mkdir -p /home/admin/cai/conf && \
  mv /home/admin/appname/bin/start.sh /home/admin/
COPY environment/cai/conf/nginx-proxy.conf /home/admin/cai/conf/apps/${APP_NAME}.conf
VOLUME /home/admin/logs /home/admin/cai/logs /home/admin/${APP_NAME}/logs
RUN echo "${APP_NAME}_${ENV_TYPE}" > /etc/ilogtail/user_defined_id
WORKDIR /home/admin/${APP_NAME}/bin
COPY ${APP_NAME}.tgz /home/admin/${APP_NAME}/target/${APP_NAME}.tgz
ENTRYPOINT ["/home/admin/start.sh"]
