#!/usr/bin/env bash
# Aone 构建入口（fin-compare 同款配方）：编译机 alios7 只能跑 node<=16，
# 跳过 swnode（release: build.plugin.skip.swnode=True）后由本脚本自装 tnpm，
# 依赖仅 busboy，node 14 即可；web/dist 已入库，build 脚本检测到即跳过前端编译。
set -e

export TNPM_UPDATER=false
export PATH=${PWD}/node_modules/.bin:$(npm prefix -g)/bin:/usr/local/gcc-5.2.0/bin:$PATH

# 自装 tnpm（需镜像自带 node/npm）
curl -sL --retry 5 --retry-delay 3 -o- https://anpm.alibaba-inc.com/open/install-tnpm-standalone.sh | bash -s latest-9
tnpm -v

tnpm i --production --aone_app_pwd=${PWD} --aone_env_type=${ENV_TYPE} --aone_app_name=${APP_NAME} --aone_schema=${SCHEMA_NAME}
tnpm run --if-present build

echo "------------- build.sh done at $(date +%Y/%m/%d\ %H:%M:%S) ------------"
