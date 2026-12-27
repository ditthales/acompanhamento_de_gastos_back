# AlmaLinux 9 com systemd, para testar deploy/setup-server.sh no CI (BE-140). Não vai para produção.
FROM public.ecr.aws/docker/library/almalinux:9
# Espelho do EPEL que responde devagar demais: troca em 20 s, em vez de travar o CI (BE-195).
RUN printf 'minrate=100k\ntimeout=20\n' >> /etc/dnf/dnf.conf
RUN dnf -y -q install systemd openssh-server openssh-clients sudo rpcbind && dnf clean all \
  && ssh-keygen -A && systemctl enable sshd rpcbind.socket
CMD ["/sbin/init"]
